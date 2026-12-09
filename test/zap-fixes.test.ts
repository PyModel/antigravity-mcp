import { describe, expect, it } from "vitest";
import { redact } from "../src/egress.js";
import { appendTail } from "../src/runner-args.js";
import { QuotaError } from "../src/quota.js";
import { runAgy } from "../src/runner.js";
import { FAST_TIMING, fakeAgy, fullCaps, testConfig } from "./support.js";

// Regression tests for the invariants refuted by the Zap proof pass
// (test/zap-proofs.test.ts holds the proofs themselves).

describe("EGR-5: unterminated private key blocks", () => {
  it("redacts a streamed block's body before its END line arrives", () => {
    const body = "MIIEowIBAAKCAQEA7bq0secretbodysecretbody";
    for (const prefix of [
      `-----BEGIN RSA PRIVATE KEY-----\n${body}`,
      `key:\n-----BEGIN PRIVATE KEY-----\r\n${body}\r\n${body}\n`,
      `-----BEGIN ENCRYPTED PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,00FF\n\n${body}`,
    ]) {
      const out = redact(prefix);
      expect(out.text).not.toContain(body.slice(0, 12));
      expect(out.count).toBe(1);
    }
  });

  it("keeps the prose after a header that is only mentioned", () => {
    const text =
      "A PEM file starts with -----BEGIN RSA PRIVATE KEY-----\nand the body follows on the next lines.";
    const out = redact(text);
    expect(out.text).toContain("and the body follows on the next lines.");
    expect(out.text).not.toContain("BEGIN RSA PRIVATE KEY");
  });

  it("leaves a complete block to the complete-block rule", () => {
    const block = "-----BEGIN PRIVATE KEY-----\nMIIBVgIBADANBg\n-----END PRIVATE KEY-----";
    const out = redact(`x ${block} y`);
    expect(out.text).toBe("x [redacted private key block] y");
    expect(out.count).toBe(1);
  });
});

describe("EGR-9: head-cut tails drop the partial word", () => {
  it("never keeps the suffix of a credential cut by the tail limit", () => {
    const key = "sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ012345";
    const line = `error: auth failed for ${key} while calling the API\n`;
    for (let max = 16; max < line.length * 2; max++) {
      const { text } = appendTail(line.repeat(3), "", max);
      for (const piece of text.split(/\s+/)) {
        if (piece && key.endsWith(piece) && piece !== key) {
          throw new Error(`max=${max} kept fragment "${piece}"`);
        }
      }
      expect(redact(text).text).not.toMatch(/[A-Z]{8}/);
    }
  });

  it("drops only a cut word, and keeps the tail whole when the cut lands on a word start", () => {
    expect(appendTail("aaaa bbbb cccc", "", 8)).toEqual({ text: " cccc", dropped: 9 });
    expect(appendTail("aaaa bbbb cccc", "", 9)).toEqual({ text: "bbbb cccc", dropped: 5 });
  });
});

describe("EGR-9: the quota detail is redacted before it is cut to 500 characters", () => {
  it("leaves no prefix of a key that straddles the cut", async () => {
    const key = "sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ012345";
    const head = "RESOURCE_EXHAUSTED (code 429): weekly usage limit reached. Resets in 3h. ";
    // Slide the key across the 500-character cut, whatever prefix classifyRun adds.
    for (let at = 440; at < 500; at++) {
      const error = `${head.padEnd(at, ".")}${key} end`;
      const agy = fakeAgy({ envelope: { status: "ERROR", error }, exitCode: 1 });
      const err = await runAgy(
        { prompt: "q", cwd: "/repo", model: "M", timeoutSec: 60 },
        testConfig,
        fullCaps,
        { spawn: agy.spawn, timing: FAST_TIMING },
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(QuotaError);
      // Persist and render redact again; a fragment below the 20-character floor would survive that.
      expect(redact((err as QuotaError).message).text, `key at ${at}`).not.toContain("sk-ABC");
    }
  });
});
