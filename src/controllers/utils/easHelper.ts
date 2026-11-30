import {
  SchemaDecodedItem,
  SchemaEncoder,
} from "@ethereum-attestation-service/eas-sdk";
import { DataHandlerContext, Log } from "@subsquid/evm-processor";
import { Store } from "@subsquid/typeorm-store";
import { AbiCoder, FunctionFragment, ParamType } from "ethers";
import * as EASContract from "../../abi/EAS";
import * as SchemaContract from "../../abi/Schema";
import { EAS_CONTRACT_ADDRESS, SCHEMA_CONTRACT_ADDRESS } from "../../constants";
import { Block } from "../../abi/abi.support";
import {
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

// The ABI types of a schema definition, in order, as ethers reads them: the
// layout an attester's data is encoded in. `ipfsHash` is the SDK's own alias
// for bytes32.
const abiTypesOf = (definition: string): string[] =>
  FunctionFragment.from(
    `func(${definition.replace(/ipfsHash (\S+)/g, "bytes32 $1")})`
  ).inputs.map((input) => input.format("sighash"));

// Why the SDK would decode attestations of this schema with the wrong types,
// or undefined if it reads every field as the definition says.
//
// The SDK rebuilds each field's type from the parsed definition and, as of
// 2.10.0, gets some shapes with tuples wrong: a fixed-size array of tuples
// becomes a dynamic one, an array inside a tuple gains a dimension, a nested
// array of tuples loses its components. Well-formed data of such a schema
// then fails to decode, or decodes into other values, whatever the attester
// sent. The shapes are not listed here: the types are compared, so this holds
// for whatever a given SDK version gets wrong.
export const getSchemaMisreading = (
  definition: string,
  fields: { name: string; signature: string }[]
): string | undefined => {
  const expected = abiTypesOf(definition);
  if (expected.length !== fields.length) {
    return `the EAS SDK reads ${fields.length} fields where it has ${expected.length}`;
  }
  for (const [index, { name, signature }] of fields.entries()) {
    let read: string;
    try {
      read = ParamType.from(signature).format("sighash");
    } catch {
      read = signature;
    }
    if (read !== expected[index]) {
      return `the EAS SDK reads its field ${index} (${JSON.stringify(name)}) as ${read} instead of ${expected[index]}`;
    }
  }
};

// The encoder for a configured project verification schema.
export const getEasSchemaEncoder = async (
  ctx: DataHandlerContext<Store>,
  block: Block,
  schemaUid: string
): Promise<SchemaEncoder> => {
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
  // the SDK cannot parse, or that lacks the fields of a project verification,
  // fails every attestation of that schema the same way. That is a schema
  // this indexer must not be configured with, not bad input. It is thrown, so
  // the batch fails before any of the schema's attestations is passed over.
  const misconfigured = (reason: string) =>
    `Schema ${schemaUid} (${JSON.stringify(schema.schema)}) is not a project verification schema, check PROJECT_VERIFY_ATTESTATION_SCHEMA: ${reason}`;

  let schemaEncoder: SchemaEncoder;
  try {
    schemaEncoder = new SchemaEncoder(schema.schema);
  } catch (error) {
    throw errorWithCause(
      misconfigured(
        `it cannot be parsed (${error instanceof Error ? error.message : String(error)})`
      ),
      error
    );
  }

  const incompatibility =
    getSchemaIncompatibility(schemaEncoder.schema) ??
    getSchemaMisreading(schema.schema, schemaEncoder.schema);
  if (incompatibility) throw new Error(misconfigured(incompatibility));

  return schemaEncoder;
};

export const getAttestationData = async (
  ctx: DataHandlerContext<Store>,
  block: Block,
  attestationUid: string,
  schemaUid: string
): Promise<{
  // Undefined when the attestation's data does not decode with its schema.
  decodedData: SchemaDecodedItem[] | undefined;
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

  const schemaEncoder = await getEasSchemaEncoder(ctx, block, schemaUid);

  // EAS does not check `data` against the schema, so anyone can attest with
  // bytes that do not decode. Only this decoding is guarded: it is pure, and
  // the types are the schema's own (getEasSchemaEncoder checked that), so
  // nothing but the payload can make it throw. The RPC calls above are not.
  //
  // It is the first thing the SDK's decodeData does. It is done here on its
  // own because decodeData goes on to rebuild the decoded values, and that
  // part can throw for what the schema is rather than for what was sent.
  try {
    AbiCoder.defaultAbiCoder()
      .decode(
        schemaEncoder.schema.map((field) => field.signature),
        data
      )
      .toArray();
  } catch {
    return { decodedData: undefined, refUID };
  }

  // The data is well formed for the schema, so a failure from here on is the
  // SDK not coping with the schema. Every attestation of the schema that
  // takes the same path fails the same way: thrown like any other schema this
  // indexer must not be configured with, never skipped.
  try {
    return { decodedData: schemaEncoder.decodeData(data), refUID };
  } catch (error) {
    throw errorWithCause(
      `Attestation ${attestationUid} is well formed for schema ${schemaUid} but the EAS SDK cannot decode it, check PROJECT_VERIFY_ATTESTATION_SCHEMA (${error instanceof Error ? error.message : String(error)})`,
      error
    );
  }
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
