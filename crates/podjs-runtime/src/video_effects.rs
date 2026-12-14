//! Remove explicitly abandoned decoder work before crossing the host bridge.
use serde_json::Value;
use std::collections::VecDeque;

// The session pool cancels an outstanding standby immediately before releasing
// its slot. If both ends are still in the outbox the guest promise has already
// rejected and no host owns the request. Keep the release itself: it can own
// older resources. Never scan an unbounded backlog or remove a consumer.
pub(super) fn discard_cancelled_prewarm(pending: &mut VecDeque<String>, release: &Value) {
    if pending.len() < 2
        || release["t"] != "service.request"
        || release["version"] != 1
        || release["method"] != "video.session.release"
        || release["args"]["discardCancelledPrewarm"] != true
    {
        return;
    }
    let Some(slot) = release["args"]["sessionId"]
        .as_str()
        .filter(|s| !s.is_empty())
    else {
        return;
    };
    let Some(cancel) = pending.back().filter(|line| line.len() <= 512) else {
        return;
    };
    let Ok(c) = serde_json::from_str::<Value>(cancel) else {
        return;
    };
    if c["t"] != "service.cancel" || c["version"] != 1 {
        return;
    }
    let Some(id) = c["id"].as_u64().filter(|id| *id != 0) else {
        return;
    };
    if release["id"].as_u64().is_none_or(|next| next <= id) {
        return;
    }
    let mut available = 64 * 1024;
    for (index, line) in pending.iter().enumerate().rev().skip(1).take(32) {
        if line.len() > available {
            return;
        }
        available -= line.len();
        let Ok(message) = serde_json::from_str::<Value>(line) else {
            return;
        };
        if message["t"] == "service.cancel" && message["id"] == id {
            return;
        }
        if message["t"] != "service.request" {
            continue;
        }
        let args = &message["args"];
        if message["id"] == id {
            if message["version"] == 1
                && message["method"] == "video.session.prepare"
                && args["sessionId"] == slot
                && args["prewarm"] == true
            {
                pending.pop_back();
                pending.remove(index);
            }
            return;
        }
        if [
            "sessionId",
            "toSessionId",
            "fromSessionId",
            "replaceSessionId",
        ]
        .iter()
        .any(|k| args[*k] == slot)
        {
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn request(id: u32, method: &str, args: Value) -> Value {
        json!({"t":"service.request","version":1,"id":id,"method":method,"args":args})
    }
    fn prepare() -> Value {
        request(
            17,
            "video.session.prepare",
            json!({"sessionId":"s1","prewarm":true}),
        )
    }
    fn cancel() -> Value {
        json!({"t":"service.cancel","version":1,"id":17,"reason":"error"})
    }
    fn release() -> Value {
        request(
            21,
            "video.session.release",
            json!({"sessionId":"s1","discardCancelledPrewarm":true}),
        )
    }
    fn pending(input: &[Value]) -> VecDeque<String> {
        input.iter().map(Value::to_string).collect()
    }
    #[test]
    fn cancelled_unclaimed_prewarm_can_be_pruned_without_reordering_other_commands() {
        let before = request(16, "video.session.play", json!({"sessionId":"a"}));
        let other = request(
            18,
            "video.session.prepare",
            json!({"sessionId":"s2","prewarm":true}),
        );
        let after = request(19, "kv.get", json!({"key":"x"}));
        let mut q = pending(&[
            before.clone(),
            prepare(),
            other.clone(),
            after.clone(),
            cancel(),
        ]);
        discard_cancelled_prewarm(&mut q, &release());
        assert_eq!(q, pending(&[before, other, after]));
    }
    #[test]
    fn ordinary_releases_foreground_work_and_already_sent_requests_stay_intact() {
        let untouched = |events: &[Value], release: Value| {
            let mut q = pending(events);
            discard_cancelled_prewarm(&mut q, &release);
            assert_eq!(q, pending(events));
        };
        untouched(&[prepare()], release());
        untouched(&[cancel()], release());
        for changed in [
            request(
                17,
                "video.session.prepare",
                json!({"sessionId":"s1","prewarm":false}),
            ),
            request(
                17,
                "video.session.prepare",
                json!({"sessionId":"s2","prewarm":true}),
            ),
            request(
                17,
                "video.session.play",
                json!({"sessionId":"s1","prewarm":true}),
            ),
            request(
                20,
                "video.session.prepare",
                json!({"sessionId":"s1","prewarm":true}),
            ),
        ] {
            untouched(&[changed, cancel()], release());
        }
        untouched(
            &[prepare(), cancel()],
            request(18, "video.session.release", json!({"sessionId":"s1"})),
        );
        for key in [
            "fromSessionId",
            "toSessionId",
            "sessionId",
            "replaceSessionId",
        ] {
            let touch = request(18, "video.session.transition", json!({(key):"s1"}));
            untouched(&[prepare(), touch.clone(), cancel()], release());
            untouched(&[prepare(), cancel(), touch], release());
        }
        let mut backlog = vec![prepare()];
        backlog.extend((100..200).map(|i| request(i, "other", json!({}))));
        backlog.push(cancel());
        untouched(&backlog, release());
        untouched(
            &[
                prepare(),
                request(20, "kv.set", json!({"value":"0".repeat(70000)})),
                cancel(),
            ],
            release(),
        );
    }
}
