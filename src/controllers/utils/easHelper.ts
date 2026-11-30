import { DataHandlerContext, Log } from "@subsquid/evm-processor";
import { Store } from "@subsquid/typeorm-store";
import { AbiCoder, FunctionFragment, ParamType } from "ethers";
import * as EASContract from "../../abi/EAS";
import * as SchemaContract from "../../abi/Schema";
import { EAS_CONTRACT_ADDRESS, SCHEMA_CONTRACT_ADDRESS } from "../../constants";
import { Block } from "../../abi/abi.support";
import {
  DecodedField,
  errorWithCause,
  getSchemaIncompatibility,
} from "./projectVerificationHelper";
import {
  Attestor,
  AttestorOrganisation,
  Organisation,
  Project,
  ProjectAttestation,
} from "../../model";

// The fields of a schema definition, in order, with the ABI types an
// attester's data is encoded in. Throws for a definition that is not one.
//
// This is how the EAS SDK's SchemaEncoder reads a definition, `ipfsHash`
// being its alias for bytes32, and it accepts the same definitions. The SDK
// itself is not used: it goes on to rebuild each field's type and, as of
// 2.10.0, gets some shapes with tuples wrong.
export const parseSchemaFields = (definition: string): ParamType[] => {
  const { inputs } = FunctionFragment.from(
    `func(${definition.replace(/ipfsHash (\S+)/g, "bytes32 $1")})`
  );
  // Builds the coder of every field, the ones decodeAttestationFields decodes
  // with: a type that parses and has no coder is found here, with the schema,
  // and not later with each attestation.
  AbiCoder.defaultAbiCoder().getDefaultValue(inputs);
  return [...inputs];
};

// The value of every field of an attestation, or undefined when its data is
// not well formed for the schema.
//
// EAS does not check `data` against the schema, so anyone can attest with
// bytes that do not decode. The decoding is pure and `fields` are the schema's
// own types with a coder each (parseSchemaFields), so nothing but the payload
// can make it throw: that alone is caught here.
//
// ethers defers some errors (a string that is not UTF-8) until the value is
// read, and a plain toArray() reads the top level only. The deep one reads
// every value, so one hidden in a tuple or an array is found as well.
//
// Only the values at the top level are handed on, as ethers decoded them: a
// project verification is read from those, and nothing is rebuilt from the
// fields it does not use.
export const decodeAttestationFields = (
  fields: readonly ParamType[],
  data: string
): DecodedField[] | undefined => {
  let values: unknown[];
  try {
    values = AbiCoder.defaultAbiCoder().decode(fields, data).toArray(true);
  } catch {
    return undefined;
  }
  return fields.map((field, index) => ({
    name: field.name,
    value: { value: values[index] },
  }));
};

// The fields of a configured project verification schema.
export const getProjectVerificationSchemaFields = async (
  ctx: DataHandlerContext<Store>,
  block: Block,
  schemaUid: string
): Promise<ParamType[]> => {
  const schemaContract = new SchemaContract.Contract(
    ctx,
    block,
    SCHEMA_CONTRACT_ADDRESS
  );

  const schema = await schemaContract.getSchema(schemaUid);

  // The registry answers an unknown uid with an all-zero record instead of
  // reverting, and EAS only accepts attestations for registered schemas. So
  // any other record than the one asked for is a fault of the node: throw, as
  // for the attestation itself below.
  if (schema.uid.toLowerCase() !== schemaUid.toLowerCase()) {
    throw new Error(
      `Schema registry returned schema ${schema.uid} for schema ${schemaUid}`
    );
  }

  // The schema text belongs to the schema, not to the attestation: one that
  // cannot be parsed, or that lacks the fields of a project verification,
  // fails every attestation of that schema the same way. That is a schema
  // this indexer must not be configured with, not bad input. It is thrown, so
  // the batch fails before any of the schema's attestations is passed over.
  const misconfigured = (reason: string) =>
    `Schema ${schemaUid} (${JSON.stringify(schema.schema)}) is not a project verification schema, check PROJECT_VERIFY_ATTESTATION_SCHEMA: ${reason}`;

  let fields: ParamType[];
  try {
    fields = parseSchemaFields(schema.schema);
  } catch (error) {
    throw errorWithCause(
      misconfigured(
        `it cannot be parsed (${error instanceof Error ? error.message : String(error)})`
      ),
      error
    );
  }

  const incompatibility = getSchemaIncompatibility(fields);
  if (incompatibility) throw new Error(misconfigured(incompatibility));

  return fields;
};

export const getAttestationData = async (
  ctx: DataHandlerContext<Store>,
  block: Block,
  attestationUid: string,
  schemaUid: string
): Promise<{
  // Undefined when the attestation's data does not decode with its schema.
  decodedData: DecodedField[] | undefined;
  refUID: string;
}> => {
  const easContract = new EASContract.Contract(
    ctx,
    block,
    EAS_CONTRACT_ADDRESS
  );

  const {
    uid: returnedUid,
    schema: returnedSchema,
    data,
    refUID,
  } = await easContract.getAttestation(attestationUid);

  // EAS answers an unknown uid with an all-zero attestation instead of
  // reverting. That, or any answer that is not the attestation the event
  // announced, is a fault of the node (lagging, wrong block), not of the
  // payload: throw so the batch is retried rather than the attestation lost.
  if (
    returnedUid.toLowerCase() !== attestationUid.toLowerCase() ||
    returnedSchema.toLowerCase() !== schemaUid.toLowerCase()
  ) {
    throw new Error(
      `EAS returned attestation ${returnedUid} with schema ${returnedSchema} for attestation ${attestationUid} with schema ${schemaUid}`
    );
  }

  const fields = await getProjectVerificationSchemaFields(
    ctx,
    block,
    schemaUid
  );

  return { decodedData: decodeAttestationFields(fields, data), refUID };
};

export const removeDuplicateProjectAttestations = async (
  ctx: DataHandlerContext<Store>,
  project: Project,
  attestor: Attestor,
  organisation: Organisation
) => {
  const attestorOrganisations = await ctx.store.findBy(AttestorOrganisation, {
    attestor,
    organisation,
  });

  for (const attestorOrganisation of attestorOrganisations) {
    const projectAttestation = await ctx.store.findOneBy(ProjectAttestation, {
      project,
      attestorOrganisation,
    });

    if (projectAttestation) {
      ctx.log.debug(
        `Removing duplicate project attestation ${projectAttestation.id}`
      );
      await ctx.store.remove(projectAttestation);
    }
  }
};
