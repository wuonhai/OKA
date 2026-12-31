use compact_str::CompactString;
use oka_store::ShortName;
use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};
use smallvec::SmallVec;

/// Proactive acceptance mode from dsh-superagent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum AcceptMode {
    /// No inferred candidate is admitted.
    Off,
    /// Inferred candidates are assessed and logged as `WouldAccept` without acting.
    Observe,
    /// Matching inferred candidates automatically create Tickets.
    Auto,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub enum GateStrength {
    NotAdmitted,
    Inferred,
    Explicit,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum AdmissionChoice {
    Ignore,
    Inferred,
    Explicit,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum AdmissionCellKind {
    ListedUnaddressed,
    UnlistedAddressed,
    UnlistedUnaddressed,
}

/// Three cells per receiving scope (dsh-superagent Admission Table).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct AdmissionRow {
    pub listed_unaddressed: AdmissionChoice,
    pub unlisted_addressed: AdmissionChoice,
    pub unlisted_unaddressed: AdmissionChoice,
}

impl AdmissionRow {
    pub fn get(&self, cell: AdmissionCellKind) -> AdmissionChoice {
        match cell {
            AdmissionCellKind::ListedUnaddressed => self.listed_unaddressed,
            AdmissionCellKind::UnlistedAddressed => self.unlisted_addressed,
            AdmissionCellKind::UnlistedUnaddressed => self.unlisted_unaddressed,
        }
    }
}

impl Default for AdmissionRow {
    fn default() -> Self {
        Self {
            listed_unaddressed: AdmissionChoice::Inferred,
            unlisted_addressed: AdmissionChoice::Ignore,
            unlisted_unaddressed: AdmissionChoice::Ignore,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct AdmissionTable {
    pub rows: FxHashMap<ShortName, AdmissionRow>,
    pub default_row: AdmissionRow,
}

impl AdmissionTable {
    pub fn row_for(&self, scope: &str) -> AdmissionRow {
        self.rows.get(scope).copied().unwrap_or(self.default_row)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RuleDef {
    pub name: ShortName,
    pub enabled: bool,
    pub instructions: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SourcePolicy {
    pub allowlist: FxHashSet<ShortName>,
    pub bot_allowlist: FxHashSet<ShortName>,
    pub admission: AdmissionTable,
    pub receive_all_scopes: FxHashSet<ShortName>,
    /// `None` means all scopes are listened (backward-compatible default).
    /// `Some(set)` limits listened scopes to `set ∪ receive_all_scopes`.
    #[serde(default)]
    pub listened_scopes: Option<FxHashSet<ShortName>>,
    /// Scopes representing direct/P2P chats where unlisted senders are never follow-ups.
    #[serde(default)]
    pub direct_scopes: FxHashSet<ShortName>,
}

impl SourcePolicy {
    pub fn is_listened(&self, scope: &str) -> bool {
        match &self.listened_scopes {
            None => true,
            Some(s) => s.contains(scope) || s.contains("*") || self.is_observed(scope),
        }
    }

    pub fn is_observed(&self, scope: &str) -> bool {
        self.receive_all_scopes.contains(scope) || self.receive_all_scopes.contains("*")
    }
}

/// Versioned authorization policy. No message text or prompt can mutate this.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Policy {
    pub accept_mode: AcceptMode,
    pub sources: FxHashMap<ShortName, SourcePolicy>,
    pub rules: Vec<RuleDef>,
    pub eval_timeout_ms: i64,
    /// Global governance pause toggle. Does NOT alter `policy_version`, but
    /// freezes Eval initiation (`evaluate_due`) and Outbox delivery (`outbox_poll_due`).
    #[serde(default)]
    pub paused: bool,
    version: u64,
}

impl Policy {
    pub fn new(
        accept_mode: AcceptMode,
        sources: FxHashMap<ShortName, SourcePolicy>,
        rules: Vec<RuleDef>,
        eval_timeout_ms: i64,
    ) -> Self {
        let mut p = Self {
            accept_mode,
            sources,
            rules,
            eval_timeout_ms,
            paused: false,
            version: 0,
        };
        p.version = p.compute_version();
        p
    }

    #[inline]
    pub fn version(&self) -> u64 {
        self.version
    }

    pub fn recompute_version(&mut self) {
        self.version = self.compute_version();
    }

    fn compute_version(&self) -> u64 {
        let mut hasher = blake3::Hasher::new();
        hasher.update(&[match self.accept_mode {
            AcceptMode::Off => 0,
            AcceptMode::Observe => 1,
            AcceptMode::Auto => 2,
        }]);
        let mut source_keys: Vec<&ShortName> = self.sources.keys().collect();
        source_keys.sort();
        for sk in source_keys {
            hasher.update(sk.as_bytes());
            let sp = &self.sources[sk];
            let mut allow: Vec<&ShortName> = sp.allowlist.iter().collect();
            allow.sort();
            hasher.update(&(allow.len() as u32).to_le_bytes());
            for a in allow {
                hasher.update(a.as_bytes());
                hasher.update(b"|");
            }
            let mut bots: Vec<&ShortName> = sp.bot_allowlist.iter().collect();
            bots.sort();
            hasher.update(&(bots.len() as u32).to_le_bytes());
            for b in bots {
                hasher.update(b.as_bytes());
                hasher.update(b"|");
            }
            let mut rows: Vec<(&ShortName, &AdmissionRow)> = sp.admission.rows.iter().collect();
            rows.sort_by_key(|(k, _)| *k);
            for (rk, rv) in rows {
                hasher.update(rk.as_bytes());
                hasher.update(&[
                    rv.listed_unaddressed as u8,
                    rv.unlisted_addressed as u8,
                    rv.unlisted_unaddressed as u8,
                ]);
            }
            hasher.update(&[
                sp.admission.default_row.listed_unaddressed as u8,
                sp.admission.default_row.unlisted_addressed as u8,
                sp.admission.default_row.unlisted_unaddressed as u8,
            ]);
        }
        let mut rules: Vec<&RuleDef> = self.rules.iter().collect();
        rules.sort_by(|a, b| a.name.cmp(&b.name));
        for r in rules {
            hasher.update(r.name.as_bytes());
            hasher.update(&[u8::from(r.enabled)]);
            hasher.update(r.instructions.as_bytes());
        }
        let digest = hasher.finalize();
        let bytes = digest.as_bytes();
        u64::from_le_bytes([
            bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
        ])
    }

    pub fn enabled_rules(&self) -> impl Iterator<Item = &RuleDef> {
        self.rules.iter().filter(|r| r.enabled)
    }

    pub fn has_enabled_rule(&self, name: &str) -> bool {
        self.rules.iter().any(|r| r.enabled && r.name.as_str() == name)
    }

    /// Validates static admission-table invariants (unaddressed cells cannot be `Explicit`).
    pub fn validate(&self) -> Result<(), &'static str> {
        for sp in self.sources.values() {
            if sp.admission.default_row.listed_unaddressed == AdmissionChoice::Explicit
                || sp.admission.default_row.unlisted_unaddressed == AdmissionChoice::Explicit
            {
                return Err("unaddressed_admission_cannot_be_explicit");
            }
            for row in sp.admission.rows.values() {
                if row.listed_unaddressed == AdmissionChoice::Explicit
                    || row.unlisted_unaddressed == AdmissionChoice::Explicit
                {
                    return Err("unaddressed_admission_cannot_be_explicit");
                }
            }
        }
        Ok(())
    }

    /// Deterministic first-layer Gate evaluation (dsh-superagent §002).
    pub fn gate(
        &self,
        source_id: &str,
        scope: &str,
        actor_id: &str,
        actor_is_bot: bool,
        addressed: bool,
        is_thread_followup: bool,
    ) -> GateVerdict {
        let Some(src) = self.sources.get(source_id) else {
            return GateVerdict::denied("unknown_source");
        };
        if !src.is_listened(scope) {
            return GateVerdict::denied("scope_not_listened");
        }
        let row = src.admission.row_for(scope);

        if actor_is_bot {
            if !src.bot_allowlist.contains(actor_id) {
                return GateVerdict::denied("bot_not_listed");
            }
            if !addressed && !src.is_observed(scope) {
                return GateVerdict::denied("bot_unaddressed_scope");
            }
            return if self.accept_mode == AcceptMode::Off {
                GateVerdict::denied("accept_mode_off")
            } else {
                GateVerdict {
                    strength: GateStrength::Inferred,
                    basis: MandateBasis::ListedBot,
                    reason: CompactString::const_new("listed_bot"),
                }
            };
        }

        let listed = src.allowlist.contains(actor_id);
        let is_direct = src.direct_scopes.contains(scope);

        if listed && addressed {
            return GateVerdict {
                strength: GateStrength::Explicit,
                basis: MandateBasis::Addressed,
                reason: CompactString::const_new("listed_addressed"),
            };
        }

        // Direct messages from unlisted senders are never admitted as thread follow-ups.
        if is_direct && !listed {
            if !addressed {
                return GateVerdict::denied("not_a_member");
            }
            return match row.unlisted_addressed {
                AdmissionChoice::Ignore => GateVerdict::denied("not_a_member"),
                AdmissionChoice::Explicit => GateVerdict {
                    strength: GateStrength::Explicit,
                    basis: MandateBasis::AdmissionCell {
                        cell: AdmissionCellKind::UnlistedAddressed,
                        observed: false,
                    },
                    reason: CompactString::const_new("admission_explicit"),
                },
                AdmissionChoice::Inferred => {
                    if self.accept_mode == AcceptMode::Off {
                        GateVerdict::denied("not_a_member")
                    } else {
                        GateVerdict {
                            strength: GateStrength::Inferred,
                            basis: MandateBasis::AdmissionCell {
                                cell: AdmissionCellKind::UnlistedAddressed,
                                observed: true,
                            },
                            reason: CompactString::const_new("admission_inferred"),
                        }
                    }
                }
            };
        }

        if is_thread_followup {
            if listed {
                return GateVerdict {
                    strength: GateStrength::Explicit,
                    basis: MandateBasis::Followup,
                    reason: CompactString::const_new("listed_followup"),
                };
            }
            // Explicit cell in admission table overrides inferred follow-up strength.
            if addressed && row.unlisted_addressed == AdmissionChoice::Explicit {
                return GateVerdict {
                    strength: GateStrength::Explicit,
                    basis: MandateBasis::AdmissionCell {
                        cell: AdmissionCellKind::UnlistedAddressed,
                        observed: false,
                    },
                    reason: CompactString::const_new("admission_explicit"),
                };
            }
            return if self.accept_mode == AcceptMode::Off {
                GateVerdict::denied("not_a_member")
            } else {
                GateVerdict {
                    strength: GateStrength::Inferred,
                    basis: MandateBasis::Followup,
                    reason: CompactString::const_new("unlisted_followup"),
                }
            };
        }

        // @-only scopes do not receive unaddressed human messages even if admission table sets inferred.
        if !addressed && !src.is_observed(scope) {
            return GateVerdict::denied(if listed { "no_mention" } else { "not_a_member" });
        }

        let (cell, choice) = match (listed, addressed) {
            (true, false) => (AdmissionCellKind::ListedUnaddressed, row.listed_unaddressed),
            (false, true) => (AdmissionCellKind::UnlistedAddressed, row.unlisted_addressed),
            (false, false) => (AdmissionCellKind::UnlistedUnaddressed, row.unlisted_unaddressed),
            (true, true) => unreachable!(),
        };

        match choice {
            AdmissionChoice::Ignore => {
                GateVerdict::denied(if !listed { "not_a_member" } else { "admission_ignore" })
            }
            AdmissionChoice::Explicit => GateVerdict {
                strength: GateStrength::Explicit,
                basis: MandateBasis::AdmissionCell {
                    cell,
                    observed: false,
                },
                reason: CompactString::const_new("admission_explicit"),
            },
            AdmissionChoice::Inferred => {
                if self.accept_mode == AcceptMode::Off {
                    GateVerdict::denied("not_a_member")
                } else {
                    GateVerdict {
                        strength: GateStrength::Inferred,
                        basis: MandateBasis::AdmissionCell {
                            cell,
                            observed: true,
                        },
                        reason: CompactString::const_new("admission_inferred"),
                    }
                }
            }
        }
    }

    fn revalidate_requester_and_cell(&self, mandate: &Mandate) -> Result<(), &'static str> {
        if mandate.basis == MandateBasis::Followup {
            if mandate.strength == GateStrength::Explicit {
                return Ok(());
            }
            let Some(src) = self.sources.get(mandate.source_id.as_str()) else {
                return Err("source_removed");
            };
            if !src.is_listened(mandate.scope.as_str()) {
                return Err("scope_not_listened");
            }
            return Ok(());
        }

        let Some(src) = self.sources.get(mandate.source_id.as_str()) else {
            return Err("source_removed");
        };
        if !src.is_listened(mandate.scope.as_str()) {
            return Err("scope_not_listened");
        }

        match mandate.basis {
            MandateBasis::Addressed => {
                if !src.allowlist.contains(mandate.actor_id.as_str()) {
                    return Err("actor_removed_from_allowlist");
                }
            }
            MandateBasis::ListedBot => {
                if !src.bot_allowlist.contains(mandate.actor_id.as_str()) {
                    return Err("bot_removed_from_allowlist");
                }
            }
            MandateBasis::AdmissionCell { cell, .. } => {
                let listed = src.allowlist.contains(mandate.actor_id.as_str());
                // A sender who addressed the agent and was since listed holds explicit authority.
                if cell == AdmissionCellKind::UnlistedAddressed && listed {
                    return Ok(());
                }
                let effective_cell =
                    if cell == AdmissionCellKind::UnlistedUnaddressed && listed {
                        AdmissionCellKind::ListedUnaddressed
                    } else {
                        cell
                    };
                if effective_cell == AdmissionCellKind::ListedUnaddressed && !listed {
                    return Err("actor_removed_from_allowlist");
                }
                let row = src.admission.row_for(mandate.scope.as_str());
                if choice_to_strength(row.get(effective_cell)) < mandate.strength {
                    return Err("admission_weakened");
                }
            }
            MandateBasis::Followup => unreachable!(),
        }
        Ok(())
    }

    /// Revalidates an ended Ticket's immutable Mandate before human follow-up resumes it.
    pub fn revalidate(&self, mandate: &Mandate) -> Result<(), &'static str> {
        let rules_valid = || {
            !mandate.matched_rules.is_empty()
                && mandate
                    .matched_rules
                    .iter()
                    .all(|r| self.has_enabled_rule(r.as_str()))
        };

        // Explicit follow-up holds in all modes regardless of source list.
        if mandate.basis == MandateBasis::Followup && mandate.strength == GateStrength::Explicit {
            return Ok(());
        }

        // Promotion of unlistedAddressed -> listed always holds as explicit.
        if let MandateBasis::AdmissionCell {
            cell: AdmissionCellKind::UnlistedAddressed,
            ..
        } = mandate.basis
        {
            if let Some(src) = self.sources.get(mandate.source_id.as_str()) {
                if !src.is_listened(mandate.scope.as_str()) {
                    return Err("scope_not_listened");
                }
                if src.allowlist.contains(mandate.actor_id.as_str()) {
                    return Ok(());
                }
            }
        }

        self.revalidate_requester_and_cell(mandate)?;

        if mandate.strength == GateStrength::Inferred {
            if self.accept_mode != AcceptMode::Auto {
                return Err("accept_mode_not_auto");
            }
            let require_rules =
                !matches!(mandate.basis, MandateBasis::ListedBot) || !mandate.matched_rules.is_empty();
            if require_rules && !rules_valid() {
                return Err("matched_rule_disabled");
            }
        }
        Ok(())
    }

    pub fn admits_inferred(&self, matched_rules: &[ShortName]) -> bool {
        self.accept_mode == AcceptMode::Auto
            && !matched_rules.is_empty()
            && matched_rules
                .iter()
                .all(|r| self.has_enabled_rule(r.as_str()))
    }
}

fn choice_to_strength(c: AdmissionChoice) -> GateStrength {
    match c {
        AdmissionChoice::Ignore => GateStrength::NotAdmitted,
        AdmissionChoice::Inferred => GateStrength::Inferred,
        AdmissionChoice::Explicit => GateStrength::Explicit,
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GateVerdict {
    pub strength: GateStrength,
    pub basis: MandateBasis,
    pub reason: ShortName,
}

impl GateVerdict {
    fn denied(reason: &'static str) -> Self {
        Self {
            strength: GateStrength::NotAdmitted,
            basis: MandateBasis::Addressed,
            reason: CompactString::const_new(reason),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum MandateBasis {
    Addressed,
    Followup,
    AdmissionCell {
        cell: AdmissionCellKind,
        observed: bool,
    },
    ListedBot,
}

/// Immutable authorization granted when a Ticket is created by Eval.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Mandate {
    pub policy_version: u64,
    pub strength: GateStrength,
    pub source_id: ShortName,
    pub scope: ShortName,
    pub actor_id: ShortName,
    pub addressed: bool,
    pub matched_rules: SmallVec<[ShortName; 4]>,
    pub basis: MandateBasis,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PolicyEffect {
    MatchedRuleChanged(ShortName),
    RequesterRevoked,
    ProactiveDisabled,
}

/// Identifies which live Tickets are impacted by a Policy version change.
pub fn policy_effects(
    old: &Policy,
    now: &Policy,
    mandate: &Mandate,
) -> SmallVec<[PolicyEffect; 4]> {
    let mut out = SmallVec::new();
    if old.version() == now.version() {
        return out;
    }
    if mandate.strength == GateStrength::Inferred && now.accept_mode != AcceptMode::Auto {
        out.push(PolicyEffect::ProactiveDisabled);
    }
    for rule_name in &mandate.matched_rules {
        let old_r = old.rules.iter().find(|r| &r.name == rule_name);
        let new_r = now.rules.iter().find(|r| &r.name == rule_name);
        match (old_r, new_r) {
            (Some(o), Some(n)) if o.enabled == n.enabled && o.instructions == n.instructions => {}
            _ => out.push(PolicyEffect::MatchedRuleChanged(rule_name.clone())),
        }
    }
    if now.revalidate_requester_and_cell(mandate).is_err()
        && !matches!(mandate.basis, MandateBasis::ListedBot)
    {
        out.push(PolicyEffect::RequesterRevoked);
    }
    out
}
