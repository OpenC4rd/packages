//! 清单里的身份与公开信息。规则对应 OpenCard 的 `packageCoordinate.ts`、`resourcePackage.ts`
//! 和 `keySlug.ts`；集市只收已经是规范写法的身份，不替投稿者改写。

use serde_json::{json, Value};
use std::collections::HashSet;

const MAX_SLUG: usize = 64;
const MAX_VERSION: usize = 64;
const MAX_TITLE: usize = 80;
const MAX_DESCRIPTION: usize = 500;
const MAX_LICENSE: usize = 64;
/// 公开条目会原样进索引，得有个上限；正常的包远到不了。
const MAX_PUBLIC_ENTRIES: usize = 256;

/// 规范 slug：小写 `a-z0-9._-`，首尾是字母或数字，没有连续的 `-`。
pub fn is_slug(value: &str) -> bool {
    let alphanumeric = |byte: Option<&u8>| {
        byte.is_some_and(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
    };
    let bytes = value.as_bytes();
    bytes.len() <= MAX_SLUG
        && alphanumeric(bytes.first())
        && alphanumeric(bytes.last())
        && bytes
            .iter()
            .all(|byte| alphanumeric(Some(byte)) || b"._-".contains(byte))
        && !value.contains("--")
}

/// 严格 semver：没有 `v` 前缀，不收构建元数据，可以有预发布段。
pub fn is_version(value: &str) -> bool {
    let number = |part: &str| {
        !part.is_empty()
            && part.bytes().all(|byte| byte.is_ascii_digit())
            && (part == "0" || !part.starts_with('0'))
    };
    let identifier = |part: &str| {
        !part.is_empty()
            && part
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
            && (number(part) || !part.bytes().all(|byte| byte.is_ascii_digit()))
    };
    let (core, prerelease) = match value.split_once('-') {
        Some((core, prerelease)) => (core, Some(prerelease)),
        None => (value, None),
    };
    value.len() <= MAX_VERSION
        && core.split('.').count() == 3
        && core.split('.').all(number)
        && prerelease.is_none_or(|text| text.split('.').all(identifier))
}

/// 控制字符和改变书写方向的字符换成空格，再去掉首尾空白。
fn clean(value: Option<&Value>) -> String {
    let unsafe_character = |character: char| {
        character.is_control()
            || matches!(character, '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
    };
    value
        .and_then(Value::as_str)
        .unwrap_or("")
        .replace(unsafe_character, " ")
        .trim()
        .to_string()
}

/// 非负整数。JSON 里写成 `5.0` 的也算，与 `Number.isInteger` 一致。
fn count(value: Option<&Value>) -> Option<u64> {
    let number = value?.as_f64()?;
    (number >= 0.0 && number.fract() == 0.0 && number <= 9_007_199_254_740_991.0)
        .then_some(number as u64)
}

/// 公开条目：不合格的和重复的直接跳过。
fn public_entries(manifest: &Value, field: &str, with_count: bool) -> Vec<Value> {
    let mut keys = HashSet::new();
    let mut result = Vec::new();
    let source = manifest["public"][field].as_array();
    for entry in source.into_iter().flatten() {
        let key = entry["key"].as_str().unwrap_or("").trim().to_lowercase();
        let title = clean(entry.get("title"));
        let count = count(entry.get("count"));
        if !is_slug(&key)
            || title.is_empty()
            || title.chars().count() > MAX_TITLE
            || (with_count && count.is_none())
            || result.len() == MAX_PUBLIC_ENTRIES
            || !keys.insert(key.clone())
        {
            continue;
        }
        result.push(if with_count {
            json!({ "key": key, "title": title, "count": count })
        } else {
            json!({ "key": key, "title": title })
        });
    }
    result
}

/// 清单里进索引的那部分；不合规时返回错误代码。
pub fn describe(manifest_json: &str) -> Result<Value, &'static str> {
    let manifest: Value = serde_json::from_str(manifest_json).map_err(|_| "manifest_invalid")?;
    let text = |field: &str| manifest[field].as_str().unwrap_or("");
    let (author, name, version) = (text("author"), text("name"), text("version"));
    if !is_slug(author) || !is_slug(name) {
        return Err("identity_invalid");
    }
    if !is_version(version) {
        return Err("version_invalid");
    }
    let mut title = clean(manifest.get("title"));
    if title.is_empty() {
        title = name.to_string();
    }
    let description = clean(manifest.get("description"));
    let license = clean(manifest.get("license"));
    if title.chars().count() > MAX_TITLE {
        return Err("title_too_long");
    }
    if description.chars().count() > MAX_DESCRIPTION {
        return Err("description_too_long");
    }
    if license.chars().count() > MAX_LICENSE {
        return Err("license_too_long");
    }
    Ok(json!({
        "ok": true,
        "author": author,
        "name": name,
        "version": version,
        "title": title,
        "description": description,
        "license": license,
        "fonts": public_entries(&manifest, "fonts", false),
        "iconSeries": public_entries(&manifest, "iconSeries", true),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slugs_must_be_canonical() {
        for good in ["a", "game-icons.net", "a_b", "0", "a.-b", &"a".repeat(64)] {
            assert!(is_slug(good), "{good}");
        }
        for bad in [
            "",
            "A",
            "a--b",
            "-a",
            "a-",
            ".a",
            "a.",
            "_a",
            "a b",
            "a/b",
            "a@b",
            "é",
            " a",
            &"a".repeat(65),
        ] {
            assert!(!is_slug(bad), "{bad}");
        }
    }

    #[test]
    fn versions_are_strict_semver_without_build() {
        for good in [
            "0.0.0",
            "1.2.3",
            "10.20.30",
            "1.0.0-beta.1",
            "1.0.0-0a",
            "1.0.0-a--b",
        ] {
            assert!(is_version(good), "{good}");
        }
        for bad in [
            "",
            "1",
            "1.2",
            "1.2.3.4",
            "v1.2.3",
            "01.2.3",
            "1.2.3+b",
            "1.2.3-",
            "1.2.3-a..b",
            "1.2.3-01",
            "1.2.3-a+b",
            " 1.2.3",
            "1.2.x",
        ] {
            assert!(!is_version(bad), "{bad}");
        }
        assert!(!is_version(&format!("1.0.0-{}", "a".repeat(60))));
    }

    #[test]
    fn identity_errors_have_their_own_codes() {
        assert_eq!(describe("nope"), Err("manifest_invalid"));
        assert_eq!(describe("[]"), Err("identity_invalid"));
        assert_eq!(
            describe(r#"{"author":"A","name":"b","version":"1.0.0"}"#),
            Err("identity_invalid")
        );
        assert_eq!(
            describe(r#"{"author":"a","name":"b","version":"v1.0.0"}"#),
            Err("version_invalid")
        );
    }

    #[test]
    fn texts_are_cleaned_and_capped() {
        let ok =
            describe(r#"{"author":"a","name":"b","version":"1.0.0","title":" x\ny ","license":7}"#)
                .unwrap();
        assert_eq!(ok["title"], "x y");
        assert_eq!(ok["description"], "");
        assert_eq!(ok["license"], "");
        let with = |field: &str, length: usize| {
            let mut manifest = json!({ "author": "a", "name": "b", "version": "1.0.0" });
            manifest[field] = json!("字".repeat(length));
            describe(&manifest.to_string())
        };
        assert!(with("title", 80).is_ok());
        assert_eq!(with("title", 81), Err("title_too_long"));
        assert_eq!(with("description", 501), Err("description_too_long"));
        assert_eq!(with("license", 65), Err("license_too_long"));
        assert_eq!(
            describe(r#"{"author":"a","name":"b","version":"1.0.0"}"#).unwrap()["title"],
            "b"
        );
    }

    #[test]
    fn bad_public_entries_are_ignored() {
        let result = describe(
            r#"{"author":"a","name":"b","version":"1.0.0","public":{
                "fonts":[{"key":" Serif ","title":"S"},{"key":"serif","title":"dup"},{"key":"x"},3],
                "iconSeries":[{"key":"d","title":"D","count":5.0},{"key":"e","title":"E","count":-1},{"key":"f","title":"F"}]}}"#,
        )
        .unwrap();
        assert_eq!(result["fonts"], json!([{ "key": "serif", "title": "S" }]));
        assert_eq!(
            result["iconSeries"],
            json!([{ "key": "d", "title": "D", "count": 5 }])
        );
        let odd = describe(r#"{"author":"a","name":"b","version":"1.0.0","public":[]}"#).unwrap();
        assert_eq!(odd["fonts"], json!([]));
    }
}
