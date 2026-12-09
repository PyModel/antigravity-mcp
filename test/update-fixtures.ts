import { createHash } from "node:crypto";
import { DEFAULT_REGISTRY, PACKAGE_NAME } from "../src/update.js";
import {
  EXPECTED_PROVENANCE_BUILD_TYPE,
  EXPECTED_PROVENANCE_BUILDER,
  EXPECTED_PROVENANCE_REPO,
  EXPECTED_PROVENANCE_WORKFLOW,
} from "../src/cli-update.js";

/** Registry, lockfile, and SLSA attestation fixtures shared by the update test files. */
export function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

const SAMPLE_TARBALL = Buffer.from("representative-tarball-bytes");
const SAMPLE_SHA512_BUF = createHash("sha512").update(SAMPLE_TARBALL).digest();
export const SAMPLE_INTEGRITY = `sha512-${SAMPLE_SHA512_BUF.toString("base64")}`;
export const SAMPLE_SHA512_HEX = SAMPLE_SHA512_BUF.toString("hex");

export function makeStagedLockfile(
  version = "1.2.0",
  integrity = SAMPLE_INTEGRITY,
  opts: {
    resolved?: string;
    extraPackages?: Record<string, { version: string; integrity: string; resolved: string }>;
  } = {},
): string {
  return JSON.stringify({
    name: "antigravity-mcp-verify-stage",
    lockfileVersion: 3,
    packages: {
      "": { name: "antigravity-mcp-verify-stage" },
      [`node_modules/${PACKAGE_NAME}`]: {
        version,
        integrity,
        resolved:
          opts.resolved ?? `${DEFAULT_REGISTRY}/${PACKAGE_NAME}/-/antigravity-mcp-${version}.tgz`,
      },
      ...opts.extraPackages,
    },
  });
}

export function makeAttestationsJson(
  overrides: {
    version?: string;
    sha512?: string;
    statementType?: string;
    buildType?: string;
    builder?: string;
    repo?: string;
    workflow?: string;
    omitSlsa?: boolean;
  } = {},
): string {
  const version = overrides.version ?? "1.2.0";
  const payload = Buffer.from(
    JSON.stringify({
      _type: overrides.statementType ?? "https://in-toto.io/Statement/v1",
      subject: [
        {
          name: `pkg:npm/${PACKAGE_NAME.replace(/^@/, "%40")}@${version}`,
          digest: { sha512: overrides.sha512 ?? SAMPLE_SHA512_HEX },
        },
      ],
      predicateType: "https://slsa.dev/provenance/v1",
      predicate: {
        buildDefinition: {
          buildType: overrides.buildType ?? EXPECTED_PROVENANCE_BUILD_TYPE,
          externalParameters: {
            workflow: {
              repository: overrides.repo ?? EXPECTED_PROVENANCE_REPO,
              path: overrides.workflow ?? EXPECTED_PROVENANCE_WORKFLOW,
            },
          },
        },
        runDetails: {
          builder: { id: overrides.builder ?? EXPECTED_PROVENANCE_BUILDER },
        },
      },
    }),
  ).toString("base64");
  return JSON.stringify({
    attestations: overrides.omitSlsa
      ? []
      : [
          {
            predicateType: "https://slsa.dev/provenance/v1",
            bundle: { dsseEnvelope: { payload } },
          },
        ],
  });
}
