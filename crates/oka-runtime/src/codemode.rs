use std::{
    cell::RefCell,
    rc::Rc,
    sync::Arc,
    time::{Duration, Instant},
};

use bytes::Bytes;
use oka_durable::{
    CodeModeCompletion, DurableEngine, DurableTx, EngineAction, MemoDispatchResult, ReplayPolicy,
};
use oka_store::{ConversationId, ShortName, TaskId};
use rquickjs::{
    context::intrinsic, Array, Context, Ctx, Function, IntoJs, Promise, Runtime,
};
use rustc_hash::FxHashMap;
use smallvec::SmallVec;

use crate::{
    error::RuntimeError,
    tools::{is_outbound_tool_name, is_sensitive_read, BuiltinTool},
};

type SandboxedIntrinsics = (
    intrinsic::Eval,
    intrinsic::Date,
    intrinsic::Json,
    intrinsic::Promise,
    intrinsic::Proxy,
    intrinsic::RegExp,
    intrinsic::RegExpCompiler,
    intrinsic::MapSet,
);

thread_local! {
    static TL_RUNTIME: RefCell<Option<Runtime>> = const { RefCell::new(None) };
}

/// Explicitly drops the calling thread's cached QuickJS `Runtime`.
pub fn release_thread_runtime() {
    TL_RUNTIME.with(|slot| {
        *slot.borrow_mut() = None;
    });
}

#[derive(Debug, Clone)]
pub struct CodeModeConfig {
    pub memory_limit_bytes: usize,
    pub max_stack_bytes: usize,
    pub max_wall_ms: u64,
    pub max_subcalls: usize,
}

impl Default for CodeModeConfig {
    fn default() -> Self {
        Self {
            memory_limit_bytes: 32 * 1024 * 1024,
            max_stack_bytes: 1024 * 1024,
            max_wall_ms: 5_000,
            max_subcalls: 256,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingSubCall {
    pub memo_key: ShortName,
    pub call_id: ShortName,
    pub tool_name: ShortName,
    pub args_json: Bytes,
    pub replay: ReplayPolicy,
    pub is_outbound: bool,
    pub taint_batch: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CodeModeRunOutcome {
    Completed { output: Bytes, taint_bits: u64 },
    Suspend { pending_calls: Vec<PendingSubCall>, taint_bits: u64 },
    Failed { error: String },
}

struct RunnerState {
    seq: usize,
    taint_bits: u64,
    pending: Vec<PendingSubCall>,
    inspect_output: Option<String>,
    subcall_limit_hit: bool,
    rng_state: u64,
}

/// Real `rquickjs` sandboxed Durable Code Mode runner.
///
/// - Reuses a thread-local `Runtime` while creating a fresh isolated
///   `Context::custom` per execution and dropping it immediately on return
///   (zero retained JS state per parked task).
/// - Uses direct C-level `ctx.json_parse` into native QuickJS values (no double JSON parse).
/// - Disables `eval`, `Function`, and prototype function constructors.
/// - Enforces memory limit, stack limit, and wall-clock interrupt deadline.
/// - Injects deterministic `Date.now()` and seeded xorshift64* `Math.random()`.
/// - Applies cross-`Promise.all` taint/egress barriers before returning `Suspend`.
pub struct CodeModeRunner;

impl CodeModeRunner {
    pub fn run(
        script: &str,
        seed: u64,
        virtual_now_ms: i64,
        replay_journal: &FxHashMap<ShortName, Bytes>,
        cfg: &CodeModeConfig,
    ) -> CodeModeRunOutcome {
        let journal_arc = Arc::new(replay_journal.clone());
        Self::run_with_journal_arc(script, seed, virtual_now_ms, &journal_arc, cfg)
    }

    pub fn run_with_journal_arc(
        script: &str,
        seed: u64,
        virtual_now_ms: i64,
        replay_journal: &Arc<FxHashMap<ShortName, Bytes>>,
        cfg: &CodeModeConfig,
    ) -> CodeModeRunOutcome {
        TL_RUNTIME.with(|slot| {
            let mut rt_guard = slot.borrow_mut();
            let rt = match rt_guard.as_ref() {
                Some(existing) => existing,
                None => match Runtime::new() {
                    Ok(created) => rt_guard.insert(created),
                    Err(e) => return CodeModeRunOutcome::Failed { error: e.to_string() },
                },
            };

            rt.set_memory_limit(cfg.memory_limit_bytes);
            rt.set_max_stack_size(cfg.max_stack_bytes);
            let deadline = Instant::now() + Duration::from_millis(cfg.max_wall_ms.max(1));
            rt.set_interrupt_handler(Some(Box::new(move || Instant::now() >= deadline)));

            let ctx = match Context::custom::<SandboxedIntrinsics>(rt) {
                Ok(c) => c,
                Err(e) => {
                    rt.set_interrupt_handler(None);
                    return CodeModeRunOutcome::Failed { error: e.to_string() };
                }
            };

            let max_subcalls = cfg.max_subcalls;
            let state = Rc::new(RefCell::new(RunnerState {
                seq: 0,
                taint_bits: 0,
                pending: Vec::new(),
                inspect_output: None,
                subcall_limit_hit: false,
                rng_state: if seed == 0 { 0x9e37_79b9_7f4a_7c15 } else { seed },
            }));

            let outcome = ctx.with(|ctx| -> Result<Option<String>, String> {
                let globals = ctx.globals();

                let state_rand = Rc::clone(&state);
                let rand_fn = Function::new(ctx.clone(), move || -> f64 {
                    let mut st = state_rand.borrow_mut();
                    let mut x = st.rng_state;
                    x ^= x >> 12;
                    x ^= x << 25;
                    x ^= x >> 27;
                    st.rng_state = x;
                    let v = x.wrapping_mul(0x2545_f491_4f6c_dd1d);
                    ((v >> 11) as f64) / ((1u64 << 53) as f64)
                })
                .map_err(|e| e.to_string())?;
                globals.set("__oka_rand", rand_fn).map_err(|e| e.to_string())?;

                let now_fn = Function::new(ctx.clone(), move || -> f64 { virtual_now_ms as f64 })
                    .map_err(|e| e.to_string())?;
                globals.set("__oka_now", now_fn).map_err(|e| e.to_string())?;

                let state_insp = Rc::clone(&state);
                let inspect_fn = Function::new(ctx.clone(), move |s: String| {
                    state_insp.borrow_mut().inspect_output = Some(s);
                })
                .map_err(|e| e.to_string())?;
                globals.set("__oka_inspect", inspect_fn).map_err(|e| e.to_string())?;

                let invoke_fn = make_invoke_fn(
                    ctx.clone(),
                    Rc::clone(&state),
                    Arc::clone(replay_journal),
                    max_subcalls,
                )
                .map_err(|e| e.to_string())?;
                globals.set("__oka_invoke", invoke_fn).map_err(|e| e.to_string())?;

                const BOOTSTRAP: &str = r#"Math.random=__oka_rand;Date.now=__oka_now;globalThis.inspect=function(v){__oka_inspect(typeof v==='string'?v:JSON.stringify(v))};globalThis.tools=new Proxy({},{get(_,p){return function(a,k){const r=__oka_invoke(String(p),a===undefined?'{}':JSON.stringify(a),k===undefined?null:String(k));if(r[0]===0)return Promise.resolve(r[1]);if(r[0]===1)return new Promise(()=>{});return Promise.reject(new Error(r[1]))}}});const _n=function(){throw new Error('dynamic code execution disabled')};Object.defineProperty(globalThis,'eval',{value:undefined,writable:false,configurable:false});Object.defineProperty(globalThis,'Function',{value:undefined,writable:false,configurable:false});try{Object.defineProperty(Object.getPrototypeOf(function(){}),'constructor',{value:_n,writable:false,configurable:false})}catch(_){}try{Object.defineProperty(Object.getPrototypeOf(async function(){}),'constructor',{value:_n,writable:false,configurable:false})}catch(_){}try{Object.defineProperty(Object.getPrototypeOf(function*(){}),'constructor',{value:_n,writable:false,configurable:false})}catch(_){}"#;
                let _: () = ctx.eval(BOOTSTRAP).map_err(|e| format!("bootstrap: {e}"))?;

                let wrapped = format!("(async()=>{{{script}}})()");
                let promise: Promise = ctx.eval(wrapped).map_err(|e| {
                    let caught = ctx.catch();
                    if caught.is_exception() {
                        format!("{caught:?}")
                    } else {
                        e.to_string()
                    }
                })?;

                if let Err(job_err) = ctx.drain_jobs() {
                    if let Ok(val) = job_err.into_value(&ctx) {
                        return Err(format!("{val:?}"));
                    }
                    return Err("job execution failed".into());
                }

                if state.borrow().subcall_limit_hit {
                    return Err("max_subcalls exceeded".into());
                }

                if !state.borrow().pending.is_empty() {
                    return Ok(None);
                }

                match promise.state() {
                    rquickjs::promise::PromiseState::Rejected => {
                        let err_val = promise.result::<rquickjs::Value>();
                        let msg = match err_val {
                            Some(Err(e)) => e.to_string(),
                            Some(Ok(v)) => format!("{v:?}"),
                            None => "promise rejected".into(),
                        };
                        Err(msg)
                    }
                    rquickjs::promise::PromiseState::Resolved => {
                        if let Some(insp) = state.borrow().inspect_output.clone() {
                            Ok(Some(insp))
                        } else if let Some(Ok(val)) = promise.result::<Option<String>>() {
                            Ok(Some(val.unwrap_or_default()))
                        } else {
                            Ok(Some(String::new()))
                        }
                    }
                    rquickjs::promise::PromiseState::Pending => {
                        Ok(state.borrow().inspect_output.clone().or_else(|| Some(String::new())))
                    }
                }
            });

            let mut st = state.borrow_mut();
            let pending = std::mem::take(&mut st.pending);
            let taint_bits = st.taint_bits;
            drop(st);
            // Drop isolated JS Context immediately and clear interrupt closure!
            drop(ctx);
            rt.set_interrupt_handler(None);

            match outcome {
                Err(error) => CodeModeRunOutcome::Failed { error },
                Ok(None) => {
                    // Cross-Promise.all taint/egress barrier!
                    let wave_tainted = taint_bits != 0
                        || pending
                            .iter()
                            .any(|c| is_sensitive_read(c.tool_name.as_str(), &c.args_json));
                    let mut calls = pending;
                    if wave_tainted {
                        for c in &mut calls {
                            if c.is_outbound {
                                c.taint_batch = true;
                            }
                        }
                    }
                    CodeModeRunOutcome::Suspend {
                        pending_calls: calls,
                        taint_bits: if wave_tainted { taint_bits | 1 } else { taint_bits },
                    }
                }
                Ok(Some(out)) => CodeModeRunOutcome::Completed {
                    output: Bytes::from(out.into_bytes()),
                    taint_bits,
                },
            }
        })
    }
}

fn make_invoke_fn<'js>(
    ctx: Ctx<'js>,
    state: Rc<RefCell<RunnerState>>,
    journal: Arc<FxHashMap<ShortName, Bytes>>,
    max_subcalls: usize,
) -> rquickjs::Result<Function<'js>> {
    Function::new(
        ctx,
        move |ctx: Ctx<'js>,
              name: String,
              args_json: String,
              explicit_key: Option<String>|
              -> rquickjs::Result<Array<'js>> {
            let mut st = state.borrow_mut();
            let seq = st.seq;
            st.seq += 1;
            let out = Array::new(ctx.clone())?;
            if seq >= max_subcalls {
                st.subcall_limit_hit = true;
                out.set(0, 2i32)?;
                out.set(1, "max_subcalls exceeded")?;
                return Ok(out);
            }
            let memo_key = match explicit_key {
                Some(k) if !k.is_empty() => ShortName::from(k),
                _ => ShortName::from(format!("seq:{seq}:{name}")),
            };
            if let Some(hit) = journal.get(&memo_key) {
                if is_sensitive_read(&name, args_json.as_bytes()) {
                    st.taint_bits |= 1;
                }
                drop(st);
                let val = match ctx.json_parse(hit.as_ref()) {
                    Ok(parsed) => parsed,
                    Err(_) => String::from_utf8_lossy(hit).into_owned().into_js(&ctx)?,
                };
                out.set(0, 0i32)?;
                out.set(1, val)?;
                return Ok(out);
            }
            let replay = BuiltinTool::from_name(&name)
                .map(BuiltinTool::replay_policy)
                .unwrap_or(ReplayPolicy::UnsafeExternal);
            let is_outbound = is_outbound_tool_name(&name);
            let call_id = ShortName::from(format!("cm_{seq}"));
            st.pending.push(PendingSubCall {
                memo_key,
                call_id,
                tool_name: ShortName::from(name),
                args_json: Bytes::from(args_json.into_bytes()),
                replay,
                is_outbound,
                taint_batch: false,
            });
            out.set(0, 1i32)?;
            Ok(out)
        },
    )
}

/// Convenience helper stepping a `CodeMode` durable task inside a single `DurableTx`:
/// replays `rquickjs` from `call_memos`, spawns any missing subcalls (respecting
/// taint/egress approval barriers), and suspends or completes the parent task.
#[allow(clippy::too_many_arguments)]
pub fn step_codemode_in_tx<T: DurableTx>(
    tx: &mut T,
    task_id: TaskId,
    expected_epoch: u64,
    conv_id: ConversationId,
    script: &str,
    seed: u64,
    virtual_now_ms: i64,
    cfg: &CodeModeConfig,
    tool_approval: impl Fn(&str) -> bool,
    now_ms: i64,
    actions: &mut SmallVec<[EngineAction; 16]>,
) -> Result<CodeModeRunOutcome, RuntimeError> {
    let mut journal: FxHashMap<ShortName, Bytes> = FxHashMap::default();
    for m in tx.list_memos(task_id)? {
        if let Some(res) = m.result_blob {
            journal.insert(m.memo_key, res);
        }
    }

    let run = CodeModeRunner::run(script, seed, virtual_now_ms, &journal, cfg);
    match &run {
        CodeModeRunOutcome::Completed { output, .. } => {
            DurableEngine::on_codemode_completed(
                tx,
                task_id,
                expected_epoch,
                CodeModeCompletion::Finished {
                    output: output.clone(),
                    is_error: false,
                },
                now_ms,
                actions,
            )?;
        }
        CodeModeRunOutcome::Failed { error } => {
            DurableEngine::on_codemode_completed(
                tx,
                task_id,
                expected_epoch,
                CodeModeCompletion::Failed {
                    error: ShortName::from(error.as_str()),
                },
                now_ms,
                actions,
            )?;
        }
        CodeModeRunOutcome::Suspend { pending_calls, .. } => {
            let mut wait_on = Vec::with_capacity(pending_calls.len());
            for call in pending_calls {
                let req_approval = tool_approval(call.tool_name.as_str());
                let res = DurableEngine::memo_lookup_or_spawn_tool(
                    tx,
                    task_id,
                    conv_id,
                    call.memo_key.as_str(),
                    call.call_id.clone(),
                    call.tool_name.clone(),
                    call.args_json.clone(),
                    call.replay,
                    call.taint_batch,
                    call.is_outbound,
                    req_approval,
                    now_ms,
                    actions,
                )?;
                match res {
                    MemoDispatchResult::Spawned { child_task_id, .. }
                    | MemoDispatchResult::AlreadyRunning(child_task_id) => {
                        wait_on.push(child_task_id);
                    }
                    MemoDispatchResult::Replayed(_) => {}
                }
            }
            DurableEngine::on_codemode_completed(
                tx,
                task_id,
                expected_epoch,
                CodeModeCompletion::SuspendOnChildren { wait_on },
                now_ms,
                actions,
            )?;
        }
    }
    Ok(run)
}
