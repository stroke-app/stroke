//! 64-bit integers across the IPC boundary, for databases that answer in JSON.
//!
//! A JavaScript number is exact only up to 2^53. Elasticsearch, CouchDB, Neo4j
//! and Cassandra send longer integers as plain JSON numbers, so the page read
//! them rounded, and saving a document after changing one field wrote every
//! rounded number back. They cross as `{"$numberLong": "..."}` instead, the form
//! MongoDB documents already use and the document grid already understands.

use serde_json::{json, Value};

const KEY: &str = "$numberLong";
const MAX_SAFE: u64 = (1 << 53) - 1;

/// Wrap the integers JavaScript can't hold. On the way to the page.
pub fn wrap(v: &mut Value) {
    match v {
        Value::Number(n) => {
            let long = n.as_i64().map_or_else(|| n.as_u64().is_some(), |i| i.unsigned_abs() > MAX_SAFE);
            if long {
                *v = json!({ KEY: n.to_string() });
            }
        }
        Value::Array(xs) => xs.iter_mut().for_each(wrap),
        Value::Object(m) => m.values_mut().for_each(wrap),
        _ => {}
    }
}

/// Back to plain numbers, on the way to the database. Only what `wrap` makes: a
/// document may hold a `$numberLong` object of its own, with a small number.
pub fn unwrap(v: &mut Value) {
    if let Some(n) = wrapped(v) {
        *v = n;
        return;
    }
    match v {
        Value::Array(xs) => xs.iter_mut().for_each(unwrap),
        Value::Object(m) => m.values_mut().for_each(unwrap),
        _ => {}
    }
}

fn wrapped(v: &Value) -> Option<Value> {
    let m = v.as_object().filter(|m| m.len() == 1)?;
    let s = m.get(KEY)?.as_str()?;
    if let Ok(i) = s.parse::<i64>() {
        return (i.unsigned_abs() > MAX_SAFE).then(|| json!(i));
    }
    s.parse::<u64>().ok().map(|u| json!(u))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn long_integers_round_trip_and_the_rest_is_left_alone() {
        let doc = json!({
            "id": 1234567890123456789_i64, "neg": -9007199254740992_i64, "max": u64::MAX,
            "edge": 9007199254740991_i64, "n": 1.5, "s": "9007199254740993",
            "deep": [{ "x": 9007199254740993_i64 }], "own": { "$numberLong": "5" },
        });
        let mut v = doc.clone();
        wrap(&mut v);
        assert_eq!(v["id"], json!({ "$numberLong": "1234567890123456789" }));
        assert_eq!(v["max"], json!({ "$numberLong": "18446744073709551615" }));
        assert_eq!(v["edge"], json!(9007199254740991_i64));
        assert_eq!(v["deep"][0]["x"], json!({ "$numberLong": "9007199254740993" }));
        assert_eq!(v["s"], "9007199254740993");
        unwrap(&mut v);
        assert_eq!(v, doc);
    }
}
