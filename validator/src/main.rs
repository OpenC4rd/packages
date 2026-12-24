//! `ocpack-check <归档> <封面输出目录>`：校验一个 `.ocpack`，向标准输出打印一个 JSON 对象。
//! 包不合规也正常退出，原因在 `code` 里；只有用法错误才以非零退出。

mod manifest;
#[allow(dead_code)]
mod package_archive;

use package_archive::{
    declared_fingerprint, hash_projection, manifest_cover, manifest_text, open_archive,
    read_zip_entry, ArchiveProjection, FINGERPRINT_PATH, MAX_ARCHIVE_BYTES,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::Path;

const MAX_COVER_BYTES: u64 = 5 * 1024 * 1024;

type Failure = (&'static str, String);

/// 指纹纸条不参与内容哈希，所以它的真实大小要单独核对：
/// `read_zip_entry` 会一直读到底，声明很小、解开很大的条目能耗尽内存。
fn check_fingerprint_size(projection: &mut ArchiveProjection) -> Result<(), String> {
    let entry = projection
        .entries
        .iter()
        .find(|entry| entry.path.eq_ignore_ascii_case(FINGERPRINT_PATH));
    let Some((index, size)) = entry.map(|entry| (entry.index, entry.size)) else {
        return Ok(());
    };
    let file = projection
        .archive
        .by_index(index)
        .map_err(|error| error.to_string())?;
    let read = std::io::copy(&mut file.take(size + 1), &mut std::io::sink())
        .map_err(|error| error.to_string())?;
    (read == size)
        .then_some(())
        .ok_or_else(|| "Package entry size mismatch".to_string())
}

fn cover_matches(extension: &str, bytes: &[u8]) -> bool {
    let ftyp_avif = bytes.get(4..8) == Some(b"ftyp")
        && bytes[8..bytes.len().min(64)]
            .chunks(4)
            .any(|brand| brand == b"avif" || brand == b"avis");
    match extension {
        "png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "jpg" | "jpeg" => bytes.starts_with(b"\xff\xd8\xff"),
        "gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "webp" => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
        "avif" => ftyp_avif,
        "svg" => std::str::from_utf8(bytes).is_ok_and(|text| text.contains("<svg")),
        _ => false,
    }
}

/// 封面缺失、过大、格式不符都只是"没有封面"。
fn read_cover(
    projection: &mut ArchiveProjection,
    manifest_json: &str,
) -> Option<(String, Vec<u8>)> {
    let cover = manifest_cover(manifest_json)?;
    let (_, extension) = cover.rsplit_once('.')?;
    let index = projection
        .entries
        .iter()
        .find(|entry| entry.path.to_lowercase() == cover)?
        .index;
    let bytes = read_zip_entry(&mut projection.archive, index, MAX_COVER_BYTES).ok()?;
    cover_matches(extension, &bytes).then(|| (format!("cover.{extension}"), bytes))
}

fn check(archive: &Path, cover_directory: &Path) -> Result<Value, Failure> {
    let invalid = |detail: String| ("archive_invalid", detail);
    let size = std::fs::metadata(archive)
        .map_err(|error| invalid(error.to_string()))?
        .len();
    if size > MAX_ARCHIVE_BYTES {
        return Err(("archive_too_large", String::new()));
    }
    let mut projection = open_archive(archive).map_err(invalid)?;
    // 先算内容哈希：它逐块读并核对每个条目的真实大小，之后整条读进内存才安全。
    let actual = hash_projection(&mut projection).map_err(invalid)?;
    check_fingerprint_size(&mut projection).map_err(invalid)?;
    let declared =
        declared_fingerprint(&mut projection).map_err(|detail| ("fingerprint_missing", detail))?;
    if actual != declared {
        return Err(("fingerprint_mismatch", String::new()));
    }
    let manifest_json =
        manifest_text(&mut projection).map_err(|detail| ("manifest_invalid", detail))?;
    let mut result = manifest::describe(&manifest_json).map_err(|code| (code, String::new()))?;

    let mut digest = Sha256::new();
    std::fs::File::open(archive)
        .and_then(|mut file| std::io::copy(&mut file, &mut digest))
        .map_err(|error| invalid(error.to_string()))?;
    result["fingerprint"] = json!(actual);
    result["size"] = json!(size);
    result["sha256"] = json!(format!("{:x}", digest.finalize()));
    if let Some((file_name, bytes)) = read_cover(&mut projection, &manifest_json) {
        std::fs::write(cover_directory.join(&file_name), bytes)
            .unwrap_or_else(|error| panic!("Cannot write the cover: {error}"));
        result["cover"] = json!(file_name);
    }
    Ok(result)
}

fn main() {
    let arguments = std::env::args_os().skip(1).collect::<Vec<_>>();
    let [archive, cover_directory] = arguments.as_slice() else {
        eprintln!("Usage: ocpack-check <archive> <cover-output-dir>");
        std::process::exit(2);
    };
    let result = check(Path::new(archive), Path::new(cover_directory))
        .unwrap_or_else(|(code, detail)| json!({ "ok": false, "code": code, "detail": detail }));
    println!("{result}");
}

#[cfg(test)]
mod tests {
    use super::*;
    use package_archive::{hash_entry_preamble, CONTENT_HASH_TAG};
    use std::io::Write;
    use std::path::PathBuf;
    use zip::{write::SimpleFileOptions, ZipWriter};

    const MANIFEST: &str = r#"{"author":"a","name":"b","version":"1.0.0","cover":"Art/Cover.PNG"}"#;
    const PNG: &[u8] = b"\x89PNG\r\n\x1a\nrest";

    struct Directory(PathBuf);

    impl Directory {
        fn new(name: &str) -> Self {
            let path =
                std::env::temp_dir().join(format!("ocpack-check-{}-{name}", std::process::id()));
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for Directory {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn fingerprint(files: &[(&str, &[u8])]) -> String {
        let mut files = files.to_vec();
        files.sort_by_key(|(path, _)| *path);
        let mut digest = Sha256::new();
        digest.update(CONTENT_HASH_TAG);
        for (path, bytes) in files {
            hash_entry_preamble(&mut digest, path, bytes.len() as u64);
            digest.update(bytes);
        }
        format!("{:x}", digest.finalize())
    }

    fn write(
        directory: &Directory,
        files: &[(&str, &[u8])],
        fingerprint: Option<&[u8]>,
    ) -> PathBuf {
        let path = directory.0.join("package.ocpack");
        let mut writer = ZipWriter::new(std::fs::File::create(&path).unwrap());
        let strip = fingerprint.map(|text| (FINGERPRINT_PATH, text));
        for (name, bytes) in files.iter().copied().chain(strip) {
            writer
                .start_file(name, SimpleFileOptions::default())
                .unwrap();
            writer.write_all(bytes).unwrap();
        }
        writer.finish().unwrap();
        path
    }

    fn code(result: Result<Value, Failure>) -> &'static str {
        result.unwrap_err().0
    }

    #[test]
    fn accepts_a_valid_package_and_extracts_its_cover() {
        let directory = Directory::new("valid");
        let files = [
            (".opencard/manifest.json", MANIFEST.as_bytes()),
            ("art/cover.png", PNG),
        ];
        let declared = fingerprint(&files);
        let path = write(&directory, &files, Some(declared.as_bytes()));
        let result = check(&path, &directory.0).unwrap();
        assert_eq!(result["fingerprint"], declared);
        assert_eq!(result["cover"], "cover.png");
        assert_eq!(std::fs::read(directory.0.join("cover.png")).unwrap(), PNG);
    }

    #[test]
    fn a_cover_with_the_wrong_content_is_no_cover() {
        let directory = Directory::new("cover");
        let files: [(&str, &[u8]); 2] = [
            (".opencard/manifest.json", MANIFEST.as_bytes()),
            ("art/cover.png", b"<html>"),
        ];
        let path = write(&directory, &files, Some(fingerprint(&files).as_bytes()));
        assert!(check(&path, &directory.0).unwrap().get("cover").is_none());
    }

    #[test]
    fn recognises_each_cover_format() {
        assert!(cover_matches("avif", b"\0\0\0\x20ftypavif\0\0\0\0"));
        assert!(cover_matches("avif", b"\0\0\0\x20ftypmif1\0\0\0\0avif"));
        assert!(!cover_matches("avif", b"\0\0\0\x20ftypheic"));
        assert!(!cover_matches("avif", b"abc"));
        assert!(cover_matches("webp", b"RIFF\0\0\0\0WEBPVP8 "));
        assert!(cover_matches("svg", b"<?xml?><svg/>"));
        assert!(!cover_matches("svg", b"\xff<svg"));
        assert!(!cover_matches("html", b"<svg"));
    }

    #[test]
    fn rejects_tampered_or_missing_fingerprints() {
        let directory = Directory::new("tampered");
        let files = [(".opencard/manifest.json", MANIFEST.as_bytes())];
        let declared = fingerprint(&files);
        let changed = MANIFEST.replace("1.0.0", "1.0.1");
        let path = write(
            &directory,
            &[(".opencard/manifest.json", changed.as_bytes())],
            Some(declared.as_bytes()),
        );
        assert_eq!(code(check(&path, &directory.0)), "fingerprint_mismatch");
        let path = write(&directory, &files, None);
        assert_eq!(code(check(&path, &directory.0)), "fingerprint_missing");
    }

    /// 条目表里把指纹纸条的大小改小：必须在整条读进内存之前就拒绝。
    #[test]
    fn rejects_a_fingerprint_that_lies_about_its_size() {
        let directory = Directory::new("lying");
        let files = [(".opencard/manifest.json", MANIFEST.as_bytes())];
        let path = write(&directory, &files, Some(&[b'0'; 100_000]));
        let mut bytes = std::fs::read(&path).unwrap();
        let real = 100_000_u32.to_le_bytes();
        while let Some(at) = bytes.windows(4).position(|window| window == real) {
            bytes[at..at + 4].copy_from_slice(&64_u32.to_le_bytes());
        }
        std::fs::write(&path, bytes).unwrap();
        let (code, detail) = check(&path, &directory.0).unwrap_err();
        assert_eq!(
            (code, detail.as_str()),
            ("archive_invalid", "Package entry size mismatch")
        );
    }

    #[test]
    fn rejects_a_file_that_is_not_an_archive() {
        let directory = Directory::new("garbage");
        let path = directory.0.join("package.ocpack");
        std::fs::write(&path, b"not a zip").unwrap();
        assert_eq!(code(check(&path, &directory.0)), "archive_invalid");
    }
}
