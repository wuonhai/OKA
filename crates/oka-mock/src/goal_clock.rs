//! In-memory reminders only. Prompts are displayed as text, never executed.
use std::{sync::Arc, time::Duration};

use chrono::{DateTime, Datelike, FixedOffset, NaiveTime};
use oka_protocol::*;

use crate::state::{AppState, MockState, new_id, now_ms};

pub fn next_run(goal: &Schedule, after: i64) -> Option<i64> {
    if goal.status != ScheduleStatus::Active || goal.timezone != "Asia/Shanghai" {
        return None;
    }
    let zone = FixedOffset::east_opt(8 * 3600)?;
    let mut date = DateTime::from_timestamp_millis(after)?
        .with_timezone(&zone)
        .date_naive();
    let mut fields = goal.expression.split_whitespace();
    let day = match goal.kind {
        ScheduleKind::Daily | ScheduleKind::Weekdays => 0,
        ScheduleKind::Weekly => match fields.next()? {
            "周日" | "周天" => 0,
            d => {
                ["周一", "周二", "周三", "周四", "周五", "周六"]
                    .iter()
                    .position(|v| *v == d)? as u32
                    + 1
            }
        },
        ScheduleKind::Monthly => fields.next()?.strip_suffix('日')?.parse().ok()?,
        ScheduleKind::Once | ScheduleKind::Cron => return None,
    };
    let time = NaiveTime::parse_from_str(fields.next()?, "%H:%M").ok()?;
    if fields.next().is_some() {
        return None;
    }
    // A monthly reminder on the 31st can skip one short month.
    for _ in 0..=62 {
        let matches = match goal.kind {
            ScheduleKind::Weekdays => date.weekday().number_from_monday() <= 5,
            ScheduleKind::Weekly => date.weekday().num_days_from_sunday() == day,
            ScheduleKind::Monthly => date.day() == day,
            _ => true,
        };
        if matches {
            let at = date
                .and_time(time)
                .and_local_timezone(zone)
                .single()?
                .timestamp_millis();
            if at > after {
                return Some(at);
            }
        }
        date = date.succ_opt()?;
    }
    None
}

pub async fn run(state: Arc<AppState>) {
    loop {
        let delay = 60_000 - now_ms().rem_euclid(60_000);
        tokio::time::sleep(Duration::from_millis(delay as u64)).await;
        tick(&state, now_ms()).await;
    }
}

async fn tick(state: &AppState, now: i64) {
    let mut guard = state.inner.write().await;
    let MockState {
        schedules,
        schedule_runs,
        messages,
        ..
    } = &mut *guard;
    for goal in schedules {
        if goal.status != ScheduleStatus::Active || !goal.next_run_at.is_some_and(|at| at <= now) {
            continue;
        }
        // Coalesce missed ticks after sleep; advance before publishing either event.
        goal.last_run_at = Some(now);
        goal.next_run_at = next_run(goal, now);
        let summary = format!("目标提醒 · {}（模拟运行）", goal.title);
        schedule_runs.insert(
            0,
            ScheduleRunRecord {
                id: new_id("srun"),
                schedule_id: goal.id.clone(),
                ran_at: now,
                outcome: "ok".into(),
                summary: summary.clone(),
                scheduled_for: None,
                task_id: None,
                message_id: None,
                error_code: None,
            },
        );
        let message = ChatMessage {
            id: new_id("msg"),
            role: MessageRole::Assistant,
            status: MessageStatus::Complete,
            created_at: now,
            thinking: None,
            blocks: vec![MessageBlock::Text { markdown: summary }],
            attachments: vec![],
            reactions: vec![],
            task_id: None,
            reply_to_id: None,
            source_channel: None,
            thread_id: None,
            reaction_version: None,
        };
        messages.push(message.clone());
        state.emit(ServerEvent::MessageUpsert { message });
        state.emit(ServerEvent::ScheduleChanged {
            schedule_id: goal.id.clone(),
            action: "ran".into(),
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(iso: &str) -> i64 {
        DateTime::parse_from_rfc3339(&format!("{iso}:00+08:00"))
            .unwrap()
            .timestamp_millis()
    }

    #[tokio::test]
    async fn next_run_handles_shanghai_dates_and_skips_short_months() {
        let state = AppState::new(ServerMode::Server);
        let mut goal = state.inner.read().await.schedules[0].clone();
        let friday = at("2027-01-29T08:30");
        for (kind, expression, expected) in [
            (ScheduleKind::Daily, "00:10", "2027-01-30T00:10"),
            (ScheduleKind::Weekdays, "08:30", "2027-02-01T08:30"),
            (ScheduleKind::Weekly, "周五 08:30", "2027-02-05T08:30"),
            (ScheduleKind::Weekly, "周日 21:30", "2027-01-31T21:30"),
            (ScheduleKind::Monthly, "31日 09:00", "2027-01-31T09:00"),
        ] {
            goal.kind = kind;
            goal.expression = expression.into();
            assert_eq!(next_run(&goal, friday), Some(at(expected)));
        }
        assert_eq!(
            next_run(&goal, at("2027-01-31T09:00")),
            Some(at("2027-03-31T09:00"))
        );
    }

    #[tokio::test]
    async fn only_active_due_goals_publish_once() {
        let state = AppState::new(ServerMode::Server);
        let now = at("2027-01-29T08:30");
        let mut data = state.inner.write().await;
        data.schedules[1].status = ScheduleStatus::Paused;
        for goal in &mut data.schedules {
            goal.next_run_at = Some(now);
        }
        let before = (data.messages.len(), data.schedule_runs.len());
        drop(data);
        tick(&state, now - 1).await;
        tick(&state, now).await;
        tick(&state, now + 500).await;
        let data = state.inner.read().await;
        assert_eq!(data.messages.len(), before.0 + 1);
        assert_eq!(data.schedule_runs.len(), before.1 + 1);
        assert_eq!(data.schedule_runs[0].ran_at, now);
        assert_eq!(data.schedules[0].last_run_at, Some(now));
        assert_eq!(data.schedules[0].next_run_at, Some(at("2027-02-01T08:30")));
    }
}
