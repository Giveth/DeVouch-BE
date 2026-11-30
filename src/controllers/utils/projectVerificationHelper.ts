import { DataHandlerContext, Log } from "@subsquid/evm-processor";
import { Store } from "@subsquid/typeorm-store";
import { ProjectVerificationAttestation } from "./types";
import { ZodError, ZodSafeParseResult } from "zod";
import { Attestor, AttestorOrganisation, Organisation } from "../../model";

export const checkProjectAttestation = async (
  ctx: DataHandlerContext<Store>,
  attestorGroup: string,
  issuer: string
): Promise<AttestorOrganisation | undefined> => {
  const organisation = await ctx.store.findOneBy(Organisation, {
    id: attestorGroup.toLocaleLowerCase(),
  });

  if (!organisation) {
    ctx.log.debug(
      `Organisation not found for schemaUid: ${attestorGroup} in project verification attestation - skipped`
    );
    return;
  }

  const attestor = await ctx.store.findOneBy(Attestor, {
    id: issuer.toLocaleLowerCase(),
  });

  if (!attestor) {
    ctx.log.debug(
      `Attestor not found for issuer: ${issuer} in project verification attestation - skipped`
    );
    return;
  }

  // Check if the attestor is part of the organisation
  const attestorOrganisation = await ctx.store.findOneBy(AttestorOrganisation, {
    attestor,
    organisation,
  });

  return attestorOrganisation;
};

// Longest project key (`<source>-<projectId>`, built by getProject), in UTF-8
// bytes, that every index it ends up in can hold.
//
// PostgreSQL refuses a B-tree index entry above 2704 bytes, header included.
// Measured on PostgreSQL 14, a text key that does not compress fits up to
// 2692 bytes and fails at 2693. The tightest index is not the `project`
// primary key but the `organisation_project` one: upsertOrganisatoinProject
// builds that id as `<project key>-<organisation id>-vouch`, which is 73 bytes
// longer than the project key (two hyphens, a 66-character organisation id and
// "vouch"). At this limit the id is 2673 bytes, 19 below the ceiling.
//
// This assumes organisation ids stay 66 characters (schema UIDs) and the
// suffix keeps its shape. If either grows, this limit has to shrink with it.
export const MAX_PROJECT_KEY_BYTES = 2600;

// Why this attestation cannot be stored, or undefined if it can: it names no
// project, or PostgreSQL could not hold it. EAS accepts any strings, so these
// are checked before anything is written.
//
// A source or id of nothing but whitespace names no project either. The
// values are trimmed for this check only: one that is not blank is stored
// exactly as it was attested, surrounding whitespace included.
//
// Only strings are judged blank. Where the schema makes one of these fields
// an address or bytes, its value arrives as hex text ("0x", the zero address,
// the zero hash) and is taken as given: nothing here says which of those, if
// any, means "no project".
export const getUnstorableReason = (
  attestation: ProjectVerificationAttestation
): string | undefined => {
  const { projectSource, projectId, comment } = attestation;

  for (const [name, value] of Object.entries({ projectSource, projectId })) {
    if (value === "") return `${name} is empty`;
    if (value.trim() === "") return `${name} is only whitespace`;
  }

  // PostgreSQL text cannot hold the NUL character.
  for (const [name, value] of Object.entries({
    projectSource,
    projectId,
    comment,
  })) {
    if (value?.includes("\u0000")) return `${name} contains a NUL character`;
  }

  const projectKey = `${projectSource.toLocaleLowerCase()}-${projectId}`;
  if (Buffer.byteLength(projectKey, "utf8") > MAX_PROJECT_KEY_BYTES) {
    return `project key is longer than ${MAX_PROJECT_KEY_BYTES} bytes`;
  }
};

// The fields a project verification is read from, and what each must decode
// to. `comment` may be missing from the schema, the others may not.
const SCHEMA_FIELDS: {
  name: string;
  decodesTo: "boolean" | "string";
  optional?: true;
}[] = [
  { name: "vouch", decodesTo: "boolean" },
  { name: "projectSource", decodesTo: "string" },
  { name: "projectId", decodesTo: "string" },
  { name: "comment", decodesTo: "string", optional: true },
];

// What a value of this ABI type is once decoded, as far as it matters here.
const decodedTypeOf = (abiType: string): string => {
  if (abiType === "bool") return "boolean";
  if (/^(string|address|bytes\d*)$/.test(abiType)) return "string";
  return "another type";
};

// Why attestations of a schema with these fields can never be read as project
// verifications, or undefined if they can.
//
// What a field decodes to depends on the schema alone, never on the
// attestation's data. So this accepts exactly the schemas whose decoded
// attestations pass ProjectVerificationAttestation: the two must be changed
// together. Fields it does not name are ignored, as parseAttestationData
// ignores them.
export const getSchemaIncompatibility = (
  fields: { name: string; type: string }[]
): string | undefined => {
  for (const { name, decodesTo, optional } of SCHEMA_FIELDS) {
    // parseAttestationData keeps the last field of a name.
    const field = fields.filter((f) => f.name === name).pop();
    if (!field) {
      if (optional) continue;
      return `it has no ${name} field`;
    }
    if (decodedTypeOf(field.type) !== decodesTo) {
      return `its ${name} field is of type ${field.type}, which does not decode to a ${decodesTo}`;
    }
  }
};

// An error with the error it came from attached, for whoever reads the log.
export const errorWithCause = (message: string, cause: unknown): Error =>
  Object.assign(new Error(message), { cause });

// Which fields failed validation and why, as one line. Built from the field
// paths and Zod's messages only, never from the rejected values.
export const describeValidationIssues = (error: ZodError): string =>
  error.issues
    .map(
      (issue) => `${issue.path.join(".") || "attestation"}: ${issue.message}`
    )
    .join("; ");

// A decoded field of an attestation, as far as a project verification is read
// from it: its name in the schema and its value. The EAS SDK's
// SchemaDecodedItem has this shape, which is where the nesting comes from.
export type DecodedField = { name: string; value: { value: unknown } };

export const parseAttestationData = (
  decodedData: DecodedField[]
): ZodSafeParseResult<ProjectVerificationAttestation> => {
  let vouch: boolean;
  let projectSource: string;
  let projectId: string;
  let comment: string;

  for (const item of decodedData) {
    const value = item.value.value;
    switch (item.name) {
      case "vouch":
        vouch = value as boolean;
        break;
      case "projectSource":
        projectSource = value as string;
        break;
      case "projectId":
        projectId = value as string;
        break;
      case "comment":
        comment = value as string;
        break;
    }
  }

  const projectVerificationAttestation: ProjectVerificationAttestation = {
    // @ts-ignore
    vouch,
    // @ts-ignore
    projectSource,
    // @ts-ignore
    projectId,
    // @ts-ignore
    comment,
  };

  return ProjectVerificationAttestation.safeParse(
    projectVerificationAttestation
  );
};
