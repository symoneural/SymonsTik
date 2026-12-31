//! C ABI over the tiktoken fork's `CoreBPE`, compiled to WebAssembly.
//!
//! The host (the extension) copies bytes into memory it gets from `tik_alloc`,
//! calls a function, and reads the answer from the result buffer. There are no
//! imports, so the module runs anywhere WebAssembly does.

use std::cell::RefCell;

use tiktoken::{CoreBPE, Rank};

struct Encoding {
    bpe: CoreBPE,
    /// Token bytes by rank. `CoreBPE` keeps its own decoder private.
    decoder: Vec<Vec<u8>>,
}

thread_local! {
    static ENCODINGS: RefCell<Vec<Encoding>> = const { RefCell::new(Vec::new()) };
    static RESULT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

const FAILED: u32 = u32::MAX;

fn fail(message: impl Into<String>) -> u32 {
    RESULT.with(|r| *r.borrow_mut() = message.into().into_bytes());
    FAILED
}

unsafe fn bytes<'a>(ptr: *const u8, len: usize) -> &'a [u8] {
    if len == 0 { &[] } else { std::slice::from_raw_parts(ptr, len) }
}

/// Reads `[u32 rank][u32 len][bytes]` records, all little-endian.
fn records(mut blob: &[u8]) -> Result<Vec<(Vec<u8>, Rank)>, String> {
    let mut out = Vec::new();
    while !blob.is_empty() {
        if blob.len() < 8 {
            return Err("truncated record header".into());
        }
        let rank = u32::from_le_bytes(blob[0..4].try_into().unwrap());
        let len = u32::from_le_bytes(blob[4..8].try_into().unwrap()) as usize;
        if blob.len() < 8 + len {
            return Err("truncated record body".into());
        }
        out.push((blob[8..8 + len].to_vec(), rank));
        blob = &blob[8 + len..];
    }
    Ok(out)
}

#[no_mangle]
pub extern "C" fn tik_alloc(len: usize) -> *mut u8 {
    let mut buf = Vec::<u8>::with_capacity(len.max(1));
    let ptr = buf.as_mut_ptr();
    std::mem::forget(buf);
    ptr
}

/// # Safety
/// `ptr` must come from `tik_alloc(len)` and not have been freed.
#[no_mangle]
pub unsafe extern "C" fn tik_free(ptr: *mut u8, len: usize) {
    drop(Vec::from_raw_parts(ptr, 0, len.max(1)));
}

#[no_mangle]
pub extern "C" fn tik_result_ptr() -> *const u8 {
    RESULT.with(|r| r.borrow().as_ptr())
}

#[no_mangle]
pub extern "C" fn tik_result_len() -> usize {
    RESULT.with(|r| r.borrow().len())
}

/// Builds an encoding and returns its handle, or `u32::MAX` with the reason in the result buffer.
///
/// # Safety
/// Each pointer must be valid for its length.
#[no_mangle]
pub unsafe extern "C" fn tik_new(
    ranks: *const u8, ranks_len: usize,
    specials: *const u8, specials_len: usize,
    pattern: *const u8, pattern_len: usize,
) -> u32 {
    let ranks = match records(bytes(ranks, ranks_len)) {
        Ok(r) => r,
        Err(e) => return fail(format!("ranks: {e}")),
    };
    let specials = match records(bytes(specials, specials_len)) {
        Ok(r) => r,
        Err(e) => return fail(format!("special tokens: {e}")),
    };
    let Ok(pattern) = std::str::from_utf8(bytes(pattern, pattern_len)) else {
        return fail("pattern is not UTF-8");
    };

    let mut specials_text = Vec::with_capacity(specials.len());
    for (token, rank) in &specials {
        match String::from_utf8(token.clone()) {
            Ok(s) => specials_text.push((s, *rank)),
            Err(_) => return fail("a special token is not UTF-8"),
        }
    }

    let size = ranks.iter().chain(&specials).map(|(_, r)| *r as usize + 1).max().unwrap_or(0);
    let mut decoder = vec![Vec::new(); size];
    for (token, rank) in ranks.iter().chain(&specials) {
        decoder[*rank as usize] = token.clone();
    }

    match CoreBPE::new::<_, _, Vec<(String, (Rank, Rank))>>(ranks, specials_text, pattern) {
        Ok(bpe) => ENCODINGS.with(|e| {
            let mut all = e.borrow_mut();
            all.push(Encoding { bpe, decoder });
            (all.len() - 1) as u32
        }),
        Err(e) => fail(e.to_string()),
    }
}

fn encode(handle: u32, text: &[u8]) -> Result<Vec<Rank>, String> {
    let text = std::str::from_utf8(text).map_err(|_| "text is not UTF-8".to_string())?;
    ENCODINGS.with(|e| {
        let all = e.borrow();
        let enc = all.get(handle as usize).ok_or("unknown encoding handle")?;
        // Special-token text in a file is just text: nothing here should become a control token.
        Ok(enc.bpe.encode_ordinary(text))
    })
}

/// Number of tokens in the text, or `u32::MAX` on error.
///
/// # Safety
/// `text` must be valid for `len` bytes.
#[no_mangle]
pub unsafe extern "C" fn tik_count(handle: u32, text: *const u8, len: usize) -> u32 {
    match encode(handle, bytes(text, len)) {
        Ok(tokens) => tokens.len() as u32,
        Err(e) => fail(e),
    }
}

/// Encodes the text. The result buffer then holds the tokens as little-endian `u32`s.
///
/// # Safety
/// `text` must be valid for `len` bytes.
#[no_mangle]
pub unsafe extern "C" fn tik_encode(handle: u32, text: *const u8, len: usize) -> u32 {
    match encode(handle, bytes(text, len)) {
        Ok(tokens) => {
            let count = tokens.len() as u32;
            RESULT.with(|r| *r.borrow_mut() = tokens.iter().flat_map(|t| t.to_le_bytes()).collect());
            count
        }
        Err(e) => fail(e),
    }
}

/// Decodes little-endian `u32` tokens. The result buffer then holds their bytes,
/// which can end in the middle of a UTF-8 character.
///
/// # Safety
/// `tokens` must be valid for `len` bytes.
#[no_mangle]
pub unsafe extern "C" fn tik_decode(handle: u32, tokens: *const u8, len: usize) -> u32 {
    let raw = bytes(tokens, len);
    ENCODINGS.with(|e| {
        let all = e.borrow();
        let Some(enc) = all.get(handle as usize) else {
            return fail("unknown encoding handle");
        };
        let mut out = Vec::with_capacity(raw.len());
        for chunk in raw.chunks_exact(4) {
            let rank = u32::from_le_bytes(chunk.try_into().unwrap()) as usize;
            match enc.decoder.get(rank) {
                Some(token) => out.extend_from_slice(token),
                None => return fail(format!("unknown token {rank}")),
            }
        }
        let size = out.len() as u32;
        RESULT.with(|r| *r.borrow_mut() = out);
        size
    })
}
