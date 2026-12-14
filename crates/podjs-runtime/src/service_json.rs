//! Check large service envelopes without building a second copy of all the
//! guest's rows and strings. The original bytes still go to QuickJS unchanged.
use serde::{
    Deserialize, Deserializer,
    de::{self, MapAccess, SeqAccess, Visitor},
};
use std::fmt;

// Ignore the *value*, not JSON errors. IgnoredAny/RawValue would also accept
// lone surrogate escapes, overflowing numbers and excessively deep subtrees.
struct Checked;
impl<'de> Deserialize<'de> for Checked {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        d.deserialize_any(Checked)
    }
}
impl<'de> Visitor<'de> for Checked {
    type Value = Self;
    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a JSON value")
    }
    fn visit_unit<E>(self) -> Result<Self, E> {
        Ok(self)
    }
    fn visit_bool<E>(self, _: bool) -> Result<Self, E> {
        Ok(self)
    }
    fn visit_i64<E>(self, _: i64) -> Result<Self, E> {
        Ok(self)
    }
    fn visit_u64<E>(self, _: u64) -> Result<Self, E> {
        Ok(self)
    }
    fn visit_f64<E>(self, _: f64) -> Result<Self, E> {
        Ok(self)
    }
    fn visit_str<E: de::Error>(self, s: &str) -> Result<Self, E> {
        // Let serde_json::Value interpret any private raw-value markers.
        if s.starts_with("$serde_json::") {
            return Err(E::custom("reserved JSON marker"));
        }
        Ok(self)
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut list: A) -> Result<Self, A::Error> {
        while list.next_element::<Checked>()?.is_some() {}
        Ok(self)
    }
    fn visit_map<A: MapAccess<'de>>(self, mut obj: A) -> Result<Self, A::Error> {
        while obj.next_entry::<Checked, Checked>()?.is_some() {}
        Ok(self)
    }
}

// Only the ordinary wire shape takes this shortcut. Future fields, duplicate
// envelope keys, escaped tags and non-objects all use the regular parser.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Reply<'a> {
    t: &'a str,
    #[serde(rename = "id")]
    _id: u64,
    #[serde(rename = "ok")]
    _ok: bool,
    #[serde(rename = "value")]
    _value: Checked,
}

pub(super) fn plain_reply(raw: &str) -> bool {
    raw.len() >= 512
        && raw.starts_with('{')
        && serde_json::from_str::<Reply<'_>>(raw).is_ok_and(|r| r.t == "service.result")
}

pub(super) enum Event {
    ServiceResult,
    Other(serde_json::Value),
}

impl Event {
    pub(super) fn parse(raw: &str) -> Option<Self> {
        if plain_reply(raw) {
            return Some(Self::ServiceResult);
        }
        let event: serde_json::Value = serde_json::from_str(raw).ok()?;
        if !event.is_object() {
            return None;
        }
        match event.get("t").and_then(serde_json::Value::as_str) {
            Some("service.result" | "browser.auth.status") => Some(Self::ServiceResult),
            _ => Some(Self::Other(event)),
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DataRequest<'a> {
    t: &'a str,
    version: u64,
    #[serde(rename = "id")]
    _id: u64,
    #[serde(rename = "method", deserialize_with = "data_method")]
    _method: (),
    #[serde(rename = "args")]
    _args: Checked,
}

// Reject other methods as soon as the tag arrives. The guest normally emits
// this field before args, which can contain a large HTTP or media payload.
fn data_method<'de, D: Deserializer<'de>>(d: D) -> Result<(), D::Error> {
    match <&str>::deserialize(d)? {
        "sql.query"
        | "sql.execute"
        | "sql.transaction"
        | "sql.transactionFull"
        | "sql.transactionGuarded"
        | "text.measure"
        | "text.layout"
        | "text.layoutBatch"
        | "text.raster"
        | "file.write" => Ok(()),
        _ => Err(de::Error::custom("requires full effect dispatch")),
    }
}

// Only opaque data operations can be queued without inspecting their arguments.
// Other effects still pass through the runtime's full dispatch checks.
pub(super) fn plain_data_request(raw: &str) -> bool {
    if raw.len() < 512 || !raw.starts_with('{') {
        return false;
    }
    let Ok(r) = serde_json::from_str::<DataRequest<'_>>(raw) else {
        return false;
    };
    r.version == 1 && r.t == "service.request"
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    #[test]
    fn routing_matches_the_full_parser_for_completions_and_input() {
        let mut examples = vec![
            "{}".to_owned(),
            "[]".to_owned(),
            "null".to_owned(),
            "{".to_owned(),
            reply(r#"["\uDEAD"]"#),
        ];
        for tag in [
            "input",
            "memory.pressure",
            "service.result",
            "browser.auth.status",
            "other",
        ] {
            let typed = reply(r#"{"t":"service.result","level":1}"#).replace("service.result", tag);
            examples.push(typed.clone());
            examples.push(typed.replace(r#""ok":true"#, r#""ok":true,"t":"input","level":2"#));
            examples.push(typed.replace(r#""ok":true"#, r#""ok":true,"t":"service.result""#));
        }
        for raw in examples {
            let expected = serde_json::from_str::<Value>(&raw)
                .ok()
                .filter(Value::is_object);
            match Event::parse(&raw) {
                None => assert!(expected.is_none()),
                Some(Event::ServiceResult) => assert!(matches!(
                    expected.unwrap()["t"].as_str(),
                    Some("service.result" | "browser.auth.status")
                )),
                Some(Event::Other(value)) => {
                    assert!(!matches!(
                        value["t"].as_str(),
                        Some("service.result" | "browser.auth.status")
                    ));
                    assert_eq!(Some(value), expected);
                }
            }
        }
    }

    #[test]
    fn data_requests_must_have_a_single_known_method_and_valid_arguments() {
        let request = json!({"t":"service.request","version":1,"id":9,"method":"sql.transaction",
            "args":{"statements":[{"sql":"UPDATE posts SET title=?","params":["界".repeat(512)]}]}})
        .to_string();
        assert!(plain_data_request(&request));
        for change in [
            request.replace("sql.transaction", "acoustic.pcm.open"),
            request.replace("sql.transaction", "video.session.release"),
            request.replace("sql.transaction", "future.method"),
            request.replace(r#""version":1"#, r#""version":1,"method":"other""#),
            request.replace(r#""version":1"#, r#""version":2"#),
            request.replace("service.request", "service.cancel"),
            request.replace("UPDATE", r"\uD800"),
            request.replace("UPDATE", r"\uXYZZ"),
            format!("[{request}]"),
        ] {
            assert!(!plain_data_request(&change));
        }
    }

    fn reply(payload: &str) -> String {
        format!(
            r#"{{"t":"service.result","id":10,"ok":true,"value":[{}, "{}"]}}"#,
            payload,
            "z".repeat(512)
        )
    }

    #[test]
    fn checks_the_entire_payload_and_only_recognizes_unambiguous_results() {
        let rows: Vec<_> = (0..128)
            .map(|i| json!({"text":"中🦁\n/\"\\","number":i,"float":-1.25,"a":[true,false,null]}))
            .collect();
        let valid = reply(&serde_json::to_string(&rows).unwrap());
        assert!(plain_reply(&valid));
        for altered in [
            valid.replace("service.result", "memory.pressure"),
            valid.replace(r#""id":10"#, r#""t":"input","id":10"#),
            valid.replace(r#""id":10"#, r#""id":10,"level":1"#),
            valid.replace("service.result", r"service.\u0072esult"),
            format!("{valid}null"),
            reply(r#"{"$serde_json::private::RawValue":"null"}"#),
            reply(r#"{"$serde_json::private::RawValue":"invalid"}"#),
        ] {
            assert!(!plain_reply(&altered));
        }
        for payload in [
            r#""\uD800""#,
            r#"{"\uDFFF":0}"#,
            "[10,]",
            "1e400",
            "-01",
            "true false",
            r#"{"v":"\x20"}"#,
        ] {
            let invalid = reply(payload);
            assert!(serde_json::from_str::<Value>(&invalid).is_err());
            assert!(!plain_reply(&invalid));
        }
        for depth in [0, 40, 122, 124, 125, 126, 127, 128, 300] {
            let msg = reply(&format!("{}1{}", "[".repeat(depth), "]".repeat(depth)));
            assert_eq!(
                plain_reply(&msg),
                serde_json::from_str::<Value>(&msg).is_ok(),
                "depth {depth}"
            );
        }
    }
}
