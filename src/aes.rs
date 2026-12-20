use aes::cipher::{block_padding::Pkcs7, BlockDecryptMut, BlockEncryptMut, KeyIvInit};
use aes::Aes128;

pub const KEY_COUNT: usize = 2;

const KEY_OLD: [u8; 16] = *b"thermalopenssl.h";
const KEY_NEW: [u8; 16] = [
    0x6b, 0xc1, 0xbe, 0xe2, 0x2e, 0x40, 0x9f, 0x96, 0xe9, 0x3d, 0x7e, 0x11, 0x73, 0x93, 0x17, 0x2a,
];

pub fn key(idx: usize) -> [u8; 16] {
    if idx == 1 {
        KEY_NEW
    } else {
        KEY_OLD
    }
}

type Enc = cbc::Encryptor<Aes128>;
type Dec = cbc::Decryptor<Aes128>;

pub fn decrypt(input: &[u8], key_idx: usize) -> Option<Vec<u8>> {
    if input.is_empty() || input.len() % 16 != 0 {
        return None;
    }
    let k = key(key_idx);
    let d = Dec::new_from_slices(&k, &k).ok()?;
    d.decrypt_padded_vec_mut::<Pkcs7>(input).ok()
}

pub fn encrypt(plain: &[u8], key_idx: usize) -> Vec<u8> {
    let k = key(key_idx);
    let e = Enc::new_from_slices(&k, &k).expect("key/iv 均为 16 字节");
    e.encrypt_padded_vec_mut::<Pkcs7>(plain)
}

pub fn is_conf_text(p: &[u8]) -> bool {
    if p.len() < 8 {
        return false;
    }
    let mut section = false;
    let mut lines = 0usize;
    for &c in p {
        if c == b'\n' {
            lines += 1;
            continue;
        }
        if c == b'\t' || c == b'\r' || (0x20..0x7f).contains(&c) {
            if c == b'[' {
                section = true;
            }
            continue;
        }
        return false;
    }
    lines > 0 && section
}

pub fn decrypt_auto(input: &[u8]) -> Option<(Vec<u8>, usize)> {
    for k in 0..KEY_COUNT {
        if let Some(p) = decrypt(input, k) {
            if p.is_empty() || is_conf_text(&p) {
                return Some((p, k));
            }
        }
    }
    None
}
