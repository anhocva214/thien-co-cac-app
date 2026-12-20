/**
 * 24-word recovery phrase (BIP39, English list, 256 bits of entropy + checksum).
 * The phrase is shown once at sign-up; its entropy feeds recoveryWrapKey().
 */
import { entropyToMnemonic, mnemonicToEntropy } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import sodium from "libsodium-wrappers";
import { CryptoError } from "./errors.ts";

export function generateRecoveryPhrase(): { phrase: string; entropy: Uint8Array } {
  const entropy = sodium.randombytes_buf(32);
  return { phrase: entropyToMnemonic(entropy, wordlist), entropy };
}

/** Accepts extra spaces, line breaks and capitals. Throws on a wrong word or checksum. */
export function recoveryEntropyFromPhrase(phrase: string): Uint8Array {
  const normalized = phrase.trim().toLowerCase().split(/\s+/).join(" ");
  let entropy: Uint8Array;
  try {
    entropy = mnemonicToEntropy(normalized, wordlist);
  } catch {
    throw new CryptoError("invalid recovery phrase");
  }
  if (entropy.length !== 32) throw new CryptoError("invalid recovery phrase");
  return entropy;
}
