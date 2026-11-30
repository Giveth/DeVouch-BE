import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  test,
} from "@jest/globals";
import { SchemaEncoder } from "@ethereum-attestation-service/eas-sdk";
import { DataHandlerContext, Log } from "@subsquid/evm-processor";
import { Store } from "@subsquid/typeorm-store";
import * as ethers from "ethers";
import type { EntityManager } from "typeorm";
import * as EASContract from "../abi/EAS";
import * as SchemaContract from "../abi/Schema";
import {
  EAS_CONTRACT_ADDRESS,
  PROJECT_VERIFY_SCHEMA,
  ZERO_UID,
} from "../constants";
import * as projectVerificationHelper from "../controllers/utils/projectVerificationHelper";
import { MAX_PROJECT_KEY_BYTES } from "../controllers/utils/projectVerificationHelper";
import { processAttest } from "../mappings/attest";
import { processBatch } from "../mappings/batch";
import { processRevokeLog } from "../mappings/revoke";
import {
  Attestor,
  AttestorOrganisation,
  Organisation,
  OrganisationProject,
  Project,
  ProjectAttestation,
} from "../model";
import {
  closeConnection,
  deleteAll,
  getTestCtx,
  getTestEntityManager,
} from "./utils";

// The real handlers run against the test database. Only the chain is faked:
// `eth_call` is answered from `chain`, ABI-encoded exactly as EAS and the
// schema registry would, so the handlers' own decoding is exercised.

const VERIFY_SCHEMA = [...PROJECT_VERIFY_SCHEMA][0];
const SCHEMA =
  "string projectSource,string projectId,bool vouch,string comment";
const ORG_ID = ethers.id("test organisation schema");
const ORG_ISSUER = ethers.getAddress(ethers.id("issuer").slice(0, 42));
// Checksummed (mixed-case) on purpose: events carry addresses in that form.
const MEMBER_A = ethers.getAddress(ethers.id("member a").slice(0, 42));
const MEMBER_B = ethers.getAddress(ethers.id("member b").slice(0, 42));
const OUTSIDER = ethers.getAddress(ethers.id("outsider").slice(0, 42));

interface ChainAttestation {
  attester: string;
  schema: string;
  refUID: string;
  data: string;
  recipient: string;
  // What the node answers as the attestation's own uid, when not the truth.
  returnedUid?: string;
}

// What the schema registry answers.
interface Registry {
  // The definition of every schema that `schemas` does not name.
  schema: string;
  // Definitions by lower-case schema uid.
  schemas?: Map<string, string>;
  // The uid of the returned record, when not the one asked for.
  returnedUid?: string;
  // Fails `getSchema` only: `getAttestation` still answers.
  failure?: Error;
}

let chain = new Map<string, ChainAttestation>();
let registry: Registry = { schema: SCHEMA };
let rpcFailure: Error | undefined;
let sequence = 0;
let warnings: string[] = [];

// What EAS answers for a uid it does not know: every field zero, no revert.
const NO_ATTESTATION: ChainAttestation = {
  attester: ethers.ZeroAddress,
  schema: ZERO_UID,
  refUID: ZERO_UID,
  data: "0x",
  recipient: ethers.ZeroAddress,
  returnedUid: ZERO_UID,
};

// Hex text of exactly `length` bytes with no repetition, so its stored size
// does not depend on PostgreSQL compressing it. The same text on every run.
const incompressible = (length: number) => {
  let text = "";
  for (let i = 0; text.length < length; i++) {
    text += ethers.id(`filler ${i}`).slice(2);
  }
  return text.slice(0, length);
};

const client = {
  call: async (_method: string, params: any[]) => {
    if (rpcFailure) throw rpcFailure;
    const { to, data } = params[0];
    if (to.toLowerCase() === EAS_CONTRACT_ADDRESS.toLowerCase()) {
      const [uid] = EASContract.abi.decodeFunctionData("getAttestation", data);
      const a = chain.get(uid) ?? NO_ATTESTATION;
      return EASContract.abi.encodeFunctionResult("getAttestation", [
        [
          a.returnedUid ?? uid,
          a.schema,
          1n,
          0n,
          0n,
          a.refUID,
          a.recipient,
          a.attester,
          true,
          a.data,
        ],
      ]);
    }
    if (registry.failure) throw registry.failure;
    const [uid] = SchemaContract.abi.decodeFunctionData("getSchema", data);
    return SchemaContract.abi.encodeFunctionResult("getSchema", [
      [
        registry.returnedUid ?? uid,
        ethers.ZeroAddress,
        true,
        registry.schemas?.get(uid.toLowerCase()) ?? registry.schema,
      ],
    ]);
  },
};

const makeLog = (
  event: "Attested" | "Revoked",
  uid: string,
  a: ChainAttestation
): Log => {
  const { topics, data } = EASContract.abi.encodeEventLog(event, [
    a.recipient,
    a.attester,
    uid,
    a.schema,
  ]);
  sequence += 1;
  const transaction = { hash: ethers.id(`tx ${event} ${uid}`) };
  return {
    topics,
    data,
    transactionHash: transaction.hash,
    block: { height: sequence, timestamp: 1_700_000_000_000 + sequence * 1000 },
    transaction,
    getTransaction: () => transaction,
  } as unknown as Log;
};

const attestOnChain = (a: ChainAttestation) => {
  sequence += 1;
  const uid = ethers.id(`attestation ${sequence}`);
  chain.set(uid, a);
  return { uid, log: makeLog("Attested", uid, a) };
};

const encode = (
  projectSource: string,
  projectId: string,
  vouch: boolean,
  comment = ""
) =>
  new SchemaEncoder(SCHEMA).encodeData([
    { name: "projectSource", value: projectSource, type: "string" },
    { name: "projectId", value: projectId, type: "string" },
    { name: "vouch", value: vouch, type: "bool" },
    { name: "comment", value: comment, type: "string" },
  ]);

// Attestation data for any schema definition, values in the schema's order.
// The types are read by ethers, not by the SDK under test.
const encodeAs = (schema: string, values: unknown[]) =>
  ethers.AbiCoder.defaultAbiCoder().encode(
    ethers.FunctionFragment.from(`func(${schema})`).inputs,
    values
  );

describe("project attestation authorization", () => {
  let em: EntityManager;
  let ctx: DataHandlerContext<Store>;

  const authorize = async (member: string) => {
    const { uid, log } = attestOnChain({
      attester: ORG_ISSUER,
      schema: ORG_ID,
      refUID: ZERO_UID,
      data: "0x",
      recipient: member,
    });
    await processAttest(ctx, log);
    return uid;
  };

  const attest = async (
    attester: string,
    refUID: string,
    data: string
  ): Promise<string> => {
    const { uid, log } = attestOnChain({
      attester,
      schema: VERIFY_SCHEMA,
      refUID,
      data,
      recipient: ethers.ZeroAddress,
    });
    await processAttest(ctx, log);
    return uid;
  };

  const revoke = async (uid: string) => {
    await processRevokeLog(ctx, makeLog("Revoked", uid, chain.get(uid)!));
  };

  // Everything an attestation can change, in one comparable value.
  const snapshot = async () => ({
    attestations: await em.query(
      `select pa.id, pa.vouch, pa.comment, pa.project_id, ao.attestor_id, ao.organisation_id
         from project_attestation pa
         join attestor_organisation ao on ao.id = pa.attestor_organisation_id
        order by pa.id`
    ),
    counters: await em.query(
      `select id, vouch, count from organisation_project order by id`
    ),
    projects: await em.query(
      `select id, total_vouches, total_flags, total_attests from project order by id`
    ),
    memberships: await em.query(
      `select id, attestor_id, organisation_id from attestor_organisation order by id`
    ),
    attestors: await em.query(`select id from attestor order by id`),
  });

  beforeEach(async () => {
    em = await getTestEntityManager();
    for (const entity of [
      ProjectAttestation,
      OrganisationProject,
      AttestorOrganisation,
      Attestor,
      Project,
      Organisation,
    ]) {
      await deleteAll(em, entity);
    }
    chain = new Map();
    registry = { schema: SCHEMA };
    rpcFailure = undefined;
    warnings = [];
    const record = (message: string) => warnings.push(message);
    const base = await getTestCtx();
    ctx = {
      ...base,
      _chain: { client },
      log: { debug: () => {}, info: () => {}, warn: record, error: record },
    } as unknown as DataHandlerContext<Store>;
    await ctx.store.upsert([
      new Organisation({
        id: ORG_ID,
        name: "Test Organisation",
        issuer: ORG_ISSUER.toLowerCase(),
      }),
      new Organisation({
        id: ZERO_UID,
        name: "No Affiliation",
        issuer: ethers.ZeroAddress,
      }),
    ]);
  });

  afterAll(async () => {
    await closeConnection();
  });

  describe("legitimate flows", () => {
    test("a member vouches with their own authorization", async () => {
      const auth = await authorize(MEMBER_A);
      const uid = await attest(MEMBER_A, auth, encode("giveth", "1", true));

      const state = await snapshot();
      expect(state.attestations).toEqual([
        {
          id: uid,
          vouch: true,
          comment: "",
          project_id: "giveth-1",
          attestor_id: MEMBER_A.toLowerCase(),
          organisation_id: ORG_ID,
        },
      ]);
      expect(state.counters).toEqual([
        { id: `giveth-1-${ORG_ID}-vouch`, vouch: true, count: 1 },
      ]);
      expect(state.projects).toEqual([
        { id: "giveth-1", total_vouches: 1, total_flags: 0, total_attests: 1 },
      ]);
    });

    test("a member flags with their own authorization", async () => {
      const auth = await authorize(MEMBER_A);
      await attest(MEMBER_A, auth, encode("giveth", "1", false, "scam"));

      const state = await snapshot();
      expect(state.attestations).toMatchObject([
        {
          vouch: false,
          comment: "scam",
          attestor_id: MEMBER_A.toLowerCase(),
          organisation_id: ORG_ID,
        },
      ]);
      expect(state.counters).toEqual([
        { id: `giveth-1-${ORG_ID}-flag`, vouch: false, count: 1 },
      ]);
      expect(state.projects).toEqual([
        { id: "giveth-1", total_vouches: 0, total_flags: 1, total_attests: 1 },
      ]);
    });

    test("an attestation without a reference counts as No Affiliation", async () => {
      await attest(OUTSIDER, ZERO_UID, encode("giveth", "1", true));

      const state = await snapshot();
      expect(state.attestations).toMatchObject([
        {
          vouch: true,
          attestor_id: OUTSIDER.toLowerCase(),
          organisation_id: ZERO_UID,
        },
      ]);
      expect(state.memberships).toEqual([
        {
          id: `NO_AFFILIATION${OUTSIDER.toLowerCase()}`,
          attestor_id: OUTSIDER.toLowerCase(),
          organisation_id: ZERO_UID,
        },
      ]);
    });

    test("an unknown reference still counts as No Affiliation", async () => {
      await attest(
        OUTSIDER,
        ethers.id("not an authorization"),
        encode("giveth", "1", true)
      );

      expect((await snapshot()).attestations).toMatchObject([
        { attestor_id: OUTSIDER.toLowerCase(), organisation_id: ZERO_UID },
      ]);
    });

    test("a member's newer attestation replaces their older one", async () => {
      const auth = await authorize(MEMBER_A);
      await attest(MEMBER_A, auth, encode("giveth", "1", true));
      const second = await attest(MEMBER_A, auth, encode("giveth", "1", false));

      const state = await snapshot();
      expect(state.attestations).toMatchObject([{ id: second, vouch: false }]);
      expect(state.projects).toEqual([
        { id: "giveth-1", total_vouches: 0, total_flags: 1, total_attests: 1 },
      ]);
    });

    test("an upper-case reference UID resolves to the member's authorization", async () => {
      const auth = await authorize(MEMBER_A);
      const upper = "0x" + auth.slice(2).toUpperCase();
      await attest(MEMBER_A, upper, encode("giveth", "1", true));

      expect((await snapshot()).attestations).toMatchObject([
        { attestor_id: MEMBER_A.toLowerCase(), organisation_id: ORG_ID },
      ]);
    });

    test("the same member in two organisations attests for each with its own authorization", async () => {
      const otherOrg = ethers.id("another organisation schema");
      await ctx.store.upsert(
        new Organisation({
          id: otherOrg,
          name: "Another Organisation",
          issuer: ORG_ISSUER.toLowerCase(),
        })
      );
      const auth = await authorize(MEMBER_A);
      const other = attestOnChain({
        attester: ORG_ISSUER,
        schema: otherOrg,
        refUID: ZERO_UID,
        data: "0x",
        recipient: MEMBER_A,
      });
      await processAttest(ctx, other.log);

      await attest(MEMBER_A, auth, encode("giveth", "1", true));
      await attest(MEMBER_A, other.uid, encode("giveth", "1", true));

      const state = await snapshot();
      expect(
        state.attestations.map((a: any) => a.organisation_id).sort()
      ).toEqual([ORG_ID, otherOrg].sort());
      expect(state.projects).toMatchObject([{ total_vouches: 2 }]);
    });
  });

  describe("an authorization issued to another account", () => {
    test("a vouch is not recorded", async () => {
      const auth = await authorize(MEMBER_A);
      const before = await snapshot();

      await attest(OUTSIDER, auth, encode("giveth", "1", true));

      expect(await snapshot()).toEqual(before);
    });

    test("a flag is not recorded", async () => {
      const auth = await authorize(MEMBER_A);
      const before = await snapshot();

      await attest(OUTSIDER, auth, encode("giveth", "1", false));

      expect(await snapshot()).toEqual(before);
    });

    test("is not recorded as No Affiliation", async () => {
      const auth = await authorize(MEMBER_A);
      await attest(OUTSIDER, auth, encode("giveth", "1", true));

      const state = await snapshot();
      expect(state.attestations).toEqual([]);
      expect(state.projects).toEqual([]);
      expect(state.attestors).toEqual([{ id: MEMBER_A.toLowerCase() }]);
    });

    test("is not accepted from another member of the same organisation", async () => {
      const authA = await authorize(MEMBER_A);
      await authorize(MEMBER_B);
      const before = await snapshot();

      await attest(MEMBER_B, authA, encode("giveth", "1", true));

      expect(await snapshot()).toEqual(before);
    });

    test("repeated attempts leave the organisation counters empty", async () => {
      const auths = [
        await authorize(MEMBER_A),
        await authorize(MEMBER_B),
        await authorize(ORG_ISSUER),
      ];
      for (const auth of auths) {
        await attest(OUTSIDER, auth, encode("giveth", "999", true));
      }

      const state = await snapshot();
      expect(state.counters).toEqual([]);
      expect(state.projects).toEqual([]);
    });

    test("leaves the owner's existing attestation and counters unchanged", async () => {
      const auth = await authorize(MEMBER_A);
      const legitimate = await attest(
        MEMBER_A,
        auth,
        encode("giveth", "1", true, "mine")
      );
      const before = await snapshot();

      await attest(OUTSIDER, auth, encode("giveth", "1", false, "forged"));

      const after = await snapshot();
      expect(after).toEqual(before);
      expect(after.attestations).toMatchObject([
        { id: legitimate, vouch: true, comment: "mine" },
      ]);
    });

    test("followed by its revocation leaves the owner's data unchanged", async () => {
      const auth = await authorize(MEMBER_A);
      await attest(MEMBER_A, auth, encode("giveth", "1", true));
      const before = await snapshot();

      const forged = await attest(OUTSIDER, auth, encode("giveth", "1", false));
      await revoke(forged);

      expect(await snapshot()).toEqual(before);
    });

    test("does not stop the next valid attestation", async () => {
      const auth = await authorize(MEMBER_A);
      await attest(OUTSIDER, auth, encode("giveth", "1", true));
      const uid = await attest(MEMBER_A, auth, encode("giveth", "1", true));

      expect((await snapshot()).attestations).toMatchObject([
        {
          id: uid,
          attestor_id: MEMBER_A.toLowerCase(),
          organisation_id: ORG_ID,
        },
      ]);
    });
  });

  describe("malformed attestations", () => {
    const invalidUtf8 = ethers.AbiCoder.defaultAbiCoder().encode(
      ["bytes", "bytes", "bool", "bytes"],
      [ethers.toUtf8Bytes("giveth"), "0xff", true, "0x"]
    );

    test.each([
      ["empty data", "0x"],
      ["truncated data", "0xdeadbeef"],
      ["garbage data", ethers.id("garbage") + ethers.id("more").slice(2)],
      ["invalid UTF-8 in a string", invalidUtf8],
      [
        "a NUL character in the comment",
        encode("giveth", "1", true, "a\u0000b"),
      ],
      ["a NUL character in the project id", encode("giveth", "1\u0000", true)],
      ["a NUL character in the source", encode("giv\u0000eth", "1", true)],
      [
        "a project id too long to index",
        encode("giveth", incompressible(12_000), true),
      ],
      ["an empty project source", encode("", "1", true)],
      ["an empty project id", encode("giveth", "", true)],
      ["an empty project source and id", encode("", "", true)],
      ["an empty rf4 project id", encode("rf4", "", true)],
      ["a project source of only whitespace", encode(" \t", "1", true)],
      ["a project id of only whitespace", encode("giveth", " \n ", true)],
      [
        "a project id of only a no-break space",
        encode("giveth", "\u00a0", true),
      ],
      ["an rf4 project id of only whitespace", encode("rf4", "  ", true)],
    ])("%s is skipped without writing anything", async (_name, data) => {
      const before = await snapshot();

      await expect(attest(OUTSIDER, ZERO_UID, data)).resolves.toBeDefined();

      expect(await snapshot()).toEqual(before);
      expect(warnings).toHaveLength(1);
    });

    test("a valid attestation after a skipped one is processed", async () => {
      await attest(OUTSIDER, ZERO_UID, "0x");
      await attest(OUTSIDER, ZERO_UID, encode("giveth", "1\u0000", true));
      const uid = await attest(OUTSIDER, ZERO_UID, encode("giveth", "1", true));

      expect((await snapshot()).attestations).toMatchObject([
        { id: uid, project_id: "giveth-1" },
      ]);
    });

    test("a blank project source or id is named in the warning", async () => {
      await attest(OUTSIDER, ZERO_UID, encode("  ", "1", true));
      await attest(OUTSIDER, ZERO_UID, encode("giveth", "\t", true));

      expect(warnings).toHaveLength(2);
      expect(warnings[0]).toContain("projectSource is only whitespace");
      expect(warnings[1]).toContain("projectId is only whitespace");
    });

    // Trimming decides whether a value is blank, nothing else: what is stored
    // is what was attested.
    test("a source and id that are not blank are stored as attested, whitespace included", async () => {
      const uid = await attest(
        OUTSIDER,
        ZERO_UID,
        encode(" Giveth ", " 1 2\t", true)
      );

      expect(warnings).toEqual([]);
      expect((await snapshot()).attestations).toMatchObject([
        { id: uid, project_id: " giveth - 1 2\t" },
      ]);
      expect(
        await em.query(`select id, source, project_id from project`)
      ).toEqual([
        { id: " giveth - 1 2\t", source: " giveth ", project_id: " 1 2\t" },
      ]);
    });

    // The processor selects the hash on the log itself, so the warning does
    // not depend on the transaction having been attached to the log.
    test("the warning has the transaction hash of a log without its transaction", async () => {
      const { log } = attestOnChain({
        attester: OUTSIDER,
        schema: VERIFY_SCHEMA,
        refUID: ZERO_UID,
        data: "0x",
        recipient: ethers.ZeroAddress,
      });
      const transactionHash = ethers.id("known transaction hash");

      await processAttest(ctx, {
        ...log,
        transactionHash,
        transaction: undefined,
      } as unknown as Log);

      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(`tx ${transactionHash}`);
      expect(warnings[0]).not.toContain("unknown");
    });

    test("the warning says which attestation was skipped, where and why", async () => {
      const { uid, log } = attestOnChain({
        attester: OUTSIDER,
        schema: VERIFY_SCHEMA,
        refUID: ZERO_UID,
        data: encode("giveth", "", true),
        recipient: ethers.ZeroAddress,
      });
      await processAttest(ctx, log);

      expect(warnings).toHaveLength(1);
      for (const part of [
        uid,
        OUTSIDER.toLowerCase(),
        `schema ${VERIFY_SCHEMA}`,
        `block ${log.block.height}`,
        `tx ${log.getTransaction().hash}`,
        "projectId is empty",
      ]) {
        expect(warnings[0]).toContain(part);
      }
    });

    // What a field decodes to depends on the schema alone, never on the data.
    // A configured schema without the fields of a project verification is a
    // wrong configuration, not bad input: skipping would pass over every
    // attestation of that schema while the height moves on.
    describe("a configured schema that is not a project verification schema", () => {
      const BIG = 2n ** 200n;

      const announce = (data: string, schema = VERIFY_SCHEMA) =>
        attestOnChain({
          attester: OUTSIDER,
          schema,
          refUID: ZERO_UID,
          data,
          recipient: ethers.ZeroAddress,
        });

      test.each([
        [
          "a missing project id",
          "string projectSource,bool vouch,string comment",
          ["giveth", true, ""],
          "projectId",
        ],
        [
          "a missing project source",
          "string projectId,bool vouch,string comment",
          ["1", true, ""],
          "projectSource",
        ],
        [
          "a missing vouch",
          "string projectSource,string projectId,string comment",
          ["giveth", "1", ""],
          "vouch",
        ],
        [
          "a vouch that is not a bool",
          "string projectSource,string projectId,string vouch,string comment",
          ["giveth", "1", "yes", ""],
          "vouch",
        ],
        [
          "a project id that is not text",
          "string projectSource,bool projectId,bool vouch,string comment",
          ["giveth", true, true, ""],
          "projectId",
        ],
        [
          "a number as the project id",
          "string projectSource,uint256 projectId,bool vouch,string comment",
          ["giveth", BIG, true, ""],
          "projectId",
        ],
        [
          "a list of project ids",
          "string projectSource,string[] projectId,bool vouch,string comment",
          ["giveth", ["1"], true, ""],
          "projectId",
        ],
        [
          "a comment that is not text",
          "string projectSource,string projectId,bool vouch,uint256 comment",
          ["giveth", "1", true, BIG],
          "comment",
        ],
        [
          "a number in another field and a missing project id",
          "string projectSource,uint256 round,bool vouch",
          ["giveth", BIG, true],
          "projectId",
        ],
        [
          "the fields of another kind of attestation",
          "uint32 projectId,bool isVerified,string organisation",
          [7, true, "giveth"],
          "vouch",
        ],
        ["no fields at all", "", [], "vouch"],
      ])(
        "%s fails the batch instead of being skipped",
        async (_name, schema, values, field) => {
          registry.schema = schema;

          // Neither data that is well formed for that schema nor data that
          // does not decode with it is skipped: the schema is judged first.
          for (const data of [encodeAs(schema, values), "0x", "0xdeadbeef"]) {
            const { log } = announce(data);
            const before = await snapshot();

            const failure: Error = await processAttest(ctx, log).then(
              () => new Error("not thrown"),
              (error) => error
            );

            expect(failure.message).toContain(
              "check PROJECT_VERIFY_ATTESTATION_SCHEMA"
            );
            expect(failure.message).toContain(VERIFY_SCHEMA);
            expect(failure.message).toContain(JSON.stringify(schema));
            expect(failure.message).toContain(field);
            expect(failure.message).not.toContain(BIG.toString());
            expect(await snapshot()).toEqual(before);
            expect(warnings).toEqual([]);
          }
        }
      );

      test("the attestation is processed once the schema is the right one", async () => {
        const { uid, log } = announce(encode("giveth", "1", true));
        registry.schema = "string projectSource,bool vouch";
        await expect(processAttest(ctx, log)).rejects.toThrow(
          "check PROJECT_VERIFY_ATTESTATION_SCHEMA"
        );

        registry.schema = SCHEMA;
        await processAttest(ctx, log);

        expect((await snapshot()).attestations).toMatchObject([
          { id: uid, project_id: "giveth-1" },
        ]);
      });

      test("a schema text that cannot be parsed keeps the parser's error", async () => {
        registry.schema = "not a schema!!";
        const { log } = announce(encode("giveth", "1", true));

        const failure: any = await processAttest(ctx, log).catch((e) => e);

        expect(failure.message).toContain("cannot be parsed");
        expect(failure.cause).toBeInstanceOf(Error);
      });

      // Cannot happen while the schema check and the validation agree. If
      // they ever stop agreeing, the attestations must not be passed over.
      test("a validation failure the schema check did not foresee fails the batch", async () => {
        const check = jest
          .spyOn(projectVerificationHelper, "getSchemaIncompatibility")
          .mockReturnValue(undefined);
        try {
          const schema = "string projectSource,uint256 projectId,bool vouch";
          registry.schema = schema;
          const { uid, log } = announce(
            encodeAs(schema, ["giveth", BIG, true])
          );
          const before = await snapshot();

          const failure: any = await processAttest(ctx, log).catch((e) => e);

          expect(check).toHaveBeenCalled();
          expect(failure.message).toContain(uid);
          expect(failure.message).toContain("is not a project verification");
          expect(failure.message).toContain("projectId");
          expect(failure.message).not.toContain(BIG.toString());
          expect(failure.cause).toBeInstanceOf(Error);
          expect(await snapshot()).toEqual(before);
          expect(warnings).toEqual([]);
        } finally {
          check.mockRestore();
        }
      });
    });

    // A project verification is read from four fields. Whatever else the
    // schema has is decoded as well, to tell malformed data from well-formed
    // data, and then left alone. The EAS SDK's own decoding is not used: it
    // rebuilds every field, gets some shapes with tuples wrong and so failed
    // on well-formed data of these schemas.
    describe("a schema with fields a project verification does not use", () => {
      const announce = (data: string, attester = OUTSIDER) =>
        attestOnChain({
          attester,
          schema: VERIFY_SCHEMA,
          refUID: ZERO_UID,
          data,
          recipient: ethers.ZeroAddress,
        });

      const batch = (...logs: Log[]) =>
        ({
          ...ctx,
          blocks: [{ logs }],
        }) as unknown as DataHandlerContext<Store>;

      test.each([
        [
          "a fixed-size array of tuples",
          "(uint256 a)[2] extra",
          [[[1n], [2n]]],
        ],
        [
          "a fixed-size array of tuples with dynamic members",
          "(uint256 a,string b)[2] extra",
          [
            [
              [1n, "x"],
              [2n, "y"],
            ],
          ],
        ],
        [
          "a tuple with a fixed-size array",
          "(uint256[2] a) extra",
          [[[1n, 2n]]],
        ],
        ["a tuple with a dynamic array", "(uint256[] a) extra", [[[1n, 2n]]]],
        [
          "a nested array of tuples",
          "(uint256 a)[][] extra",
          [[[[1n]], [[2n]]]],
        ],
        [
          "an array of tuples with arrays",
          "(string[] a)[] extra",
          [[[["x", "y"]], [[]]]],
        ],
        [
          "an array of tuples in a tuple",
          "((uint256 a)[] inner) extra",
          [[[[1n], [2n]]]],
        ],
      ])(
        "%s is ignored, before or after the project's fields",
        async (_name, extra, extraValues) => {
          const stored = [];
          // A static field in front moves every field behind it.
          for (const [projectId, schema] of [
            ["1", `${SCHEMA},${extra}`],
            ["2", `${extra},${SCHEMA}`],
          ]) {
            registry.schema = schema;
            const project = ["giveth", projectId, true, `comment ${projectId}`];
            const uid = await attest(
              OUTSIDER,
              ZERO_UID,
              encodeAs(
                schema,
                schema.startsWith(SCHEMA)
                  ? [...project, ...extraValues]
                  : [...extraValues, ...project]
              )
            );
            stored.push({
              id: uid,
              project_id: `giveth-${projectId}`,
              vouch: true,
              comment: `comment ${projectId}`,
            });
          }

          expect(warnings).toEqual([]);
          const state = await snapshot();
          expect(state.attestations).toHaveLength(2);
          expect(state.attestations).toEqual(
            expect.arrayContaining(stored.map(expect.objectContaining))
          );

          await attest(MEMBER_B, ZERO_UID, "0xdeadbeef");

          expect(await snapshot()).toEqual(state);
          expect(warnings).toHaveLength(1);
          expect(warnings[0]).toContain("data does not match the schema");
        }
      );

      // The SDK read the types of this schema right and still threw on this
      // data: it cannot rebuild an array of tuples inside a tuple once the
      // array holds more tuples than a tuple has members.
      describe("data the SDK could not rebuild", () => {
        const schema = `${SCHEMA},((uint256 a)[] inner) extra`;
        const fixture = () =>
          encodeAs(schema, ["giveth", "1", false, "fine", [[[1n], [2n]]]]);

        beforeEach(() => {
          registry.schema = schema;
        });

        test("is stored, and the log after it is processed", async () => {
          const first = announce(fixture());
          const last = announce(
            encodeAs(schema, ["giveth", "2", true, "", [[]]]),
            MEMBER_B
          );

          await expect(
            processBatch(batch(first.log, last.log))
          ).resolves.toBeUndefined();

          expect(warnings).toEqual([]);
          const state = await snapshot();
          expect(state.attestations).toHaveLength(2);
          expect(state.attestations).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                id: first.uid,
                project_id: "giveth-1",
                vouch: false,
                comment: "fine",
                attestor_id: OUTSIDER.toLowerCase(),
              }),
              expect.objectContaining({
                id: last.uid,
                project_id: "giveth-2",
                vouch: true,
                comment: "",
                attestor_id: MEMBER_B.toLowerCase(),
              }),
            ])
          );
          expect(state.projects).toEqual([
            {
              id: "giveth-1",
              total_vouches: 0,
              total_flags: 1,
              total_attests: 1,
            },
            {
              id: "giveth-2",
              total_vouches: 1,
              total_flags: 0,
              total_attests: 1,
            },
          ]);
        });

        test("an unavailable node and a failing database still fail the batch", async () => {
          rpcFailure = new Error("rpc unavailable");
          await expect(
            processBatch(batch(announce(fixture()).log))
          ).rejects.toThrow("rpc unavailable");
          rpcFailure = undefined;

          registry.failure = new Error("schema rpc unavailable");
          await expect(
            processBatch(batch(announce(fixture()).log))
          ).rejects.toThrow("schema rpc unavailable");
          registry.failure = undefined;

          const failing = {
            ...batch(announce(fixture()).log),
            store: new Proxy(ctx.store, {
              get: (target, property) => {
                const value = Reflect.get(target, property);
                if (typeof value !== "function") return value;
                if (property !== "upsert") return value.bind(target);
                return async () => {
                  throw new Error("database unavailable");
                };
              },
            }),
          } as unknown as DataHandlerContext<Store>;
          await expect(processBatch(failing)).rejects.toThrow(
            "database unavailable"
          );

          expect(warnings).toEqual([]);
        });
      });

      // ethers reports a string that is not UTF-8 only when the value is
      // read. One inside a tuple or an array is not read by decoding the top
      // level, so it has to be looked for: it is malformed data like any
      // other, skipped and not a reason to fail the batch.
      describe("a string that is not UTF-8 inside a field", () => {
        const OK = ethers.hexlify(ethers.toUtf8Bytes("ok"));
        const BAD = "0xff";

        // The field as the schema has it, the same field with `bytes` for
        // `string` to encode any bytes with, and its value given the bytes of
        // one of its strings.
        const NESTED: [
          string,
          string,
          string,
          (text: string) => unknown,
          (text: string) => unknown,
        ][] = [
          [
            "a tuple",
            "(uint256 a,string b) meta",
            "(uint256 a,bytes b) meta",
            (text) => [1n, text],
            (text) => [1n, text],
          ],
          [
            "an array",
            "string[] tags",
            "bytes[] tags",
            (text) => [OK, text],
            (text) => ["ok", text],
          ],
          [
            "a fixed-size array",
            "string[2] pair",
            "bytes[2] pair",
            (text) => [text, OK],
            (text) => [text, "ok"],
          ],
          [
            "a nested array",
            "string[][] grid",
            "bytes[][] grid",
            (text) => [[OK], [OK, text]],
            (text) => [["ok"], ["ok", text]],
          ],
          [
            "an array of tuples",
            "(string s)[] list",
            "(bytes s)[] list",
            (text) => [[OK], [text]],
            (text) => [["ok"], [text]],
          ],
          [
            "a tuple in a tuple",
            "((string s,uint256 n) inner,bool flag) meta",
            "((bytes s,uint256 n) inner,bool flag) meta",
            (text) => [[text, 1n], true],
            (text) => [[text, 1n], true],
          ],
        ];

        test.each(NESTED)(
          "of %s is skipped without writing anything, and valid strings there are read",
          async (_name, field, bytesField, withBytes, withText) => {
            const schema = `${SCHEMA},${field}`;
            registry.schema = schema;
            const project = (id: string) => ["giveth", id, true, "fine"];

            const valid = await attest(
              OUTSIDER,
              ZERO_UID,
              encodeAs(schema, [...project("1"), withText("text")])
            );
            const state = await snapshot();
            expect(state.attestations).toMatchObject([
              { id: valid, project_id: "giveth-1", comment: "fine" },
            ]);
            expect(warnings).toEqual([]);

            // The project's own fields are well formed: only the nested
            // string is not.
            const malformed = announce(
              encodeAs(
                `bytes projectSource,bytes projectId,bool vouch,bytes comment,${bytesField}`,
                [
                  ethers.toUtf8Bytes("giveth"),
                  ethers.toUtf8Bytes("2"),
                  true,
                  ethers.toUtf8Bytes("fine"),
                  withBytes(BAD),
                ]
              ),
              MEMBER_B
            );
            const last = announce(
              encodeAs(schema, [...project("3"), withText("more text")]),
              MEMBER_B
            );

            await expect(
              processAttest(ctx, malformed.log)
            ).resolves.toBeUndefined();

            expect(await snapshot()).toEqual(state);
            expect(warnings).toHaveLength(1);
            expect(warnings[0]).toContain(malformed.uid);
            expect(warnings[0]).toContain("data does not match the schema");

            // In a batch, the valid log after it is processed.
            await expect(
              processBatch(batch(malformed.log, last.log))
            ).resolves.toBeUndefined();

            expect(warnings).toHaveLength(2);
            const after = await snapshot();
            expect(after.attestations.map((a: any) => a.id).sort()).toEqual(
              [valid, last.uid].sort()
            );
            expect(after.projects.map((p: any) => p.id)).toEqual([
              "giveth-1",
              "giveth-3",
            ]);
          }
        );
      });
    });

    describe("a schema that is a project verification schema", () => {
      test.each([
        [
          "the fields in another order",
          "bool vouch,string comment,string projectId,string projectSource",
          [true, "fine", "1", "giveth"],
          { project_id: "giveth-1", comment: "fine" },
        ],
        [
          "no comment field",
          "string projectSource,string projectId,bool vouch",
          ["giveth", "1", true],
          { project_id: "giveth-1", comment: null },
        ],
        [
          "additional fields",
          "uint256 round,string projectSource,string projectId,bool vouch,string comment,address reviewer,string[] tags",
          [2n ** 200n, "giveth", "1", true, "fine", OUTSIDER, ["a", "b"]],
          { project_id: "giveth-1", comment: "fine" },
        ],
        [
          "tuples and arrays",
          "(uint256 a,string b) meta,string projectSource,string projectId,bool vouch,string comment,(uint256 a)[] list,string[2] pair,uint256[2][] grid",
          [
            [1n, "x"],
            "giveth",
            "1",
            true,
            "fine",
            [[1n], [2n], [3n]],
            ["a", "b"],
            [[1n, 2n]],
          ],
          { project_id: "giveth-1", comment: "fine" },
        ],
        [
          "a project id of a type that decodes to text",
          "string projectSource,bytes32 projectId,bool vouch,string comment",
          ["giveth", ethers.id("project"), true, ""],
          { project_id: `giveth-${ethers.id("project")}`, comment: "" },
        ],
      ])(
        "%s is read, and malformed data for it is skipped",
        async (_name, schema, values, stored) => {
          registry.schema = schema;

          const uid = await attest(
            OUTSIDER,
            ZERO_UID,
            encodeAs(schema, values)
          );

          expect(warnings).toEqual([]);
          const state = await snapshot();
          expect(state.attestations).toMatchObject([
            { id: uid, vouch: true, ...stored },
          ]);

          await attest(MEMBER_B, ZERO_UID, "0xdeadbeef");

          expect(await snapshot()).toEqual(state);
          expect(warnings).toHaveLength(1);
          expect(warnings[0]).toContain("data does not match the schema");
        }
      );
    });

    describe("several configured schemas", () => {
      const OTHER_SCHEMA = ethers.id("another project verification schema");
      const OTHER_DEFINITION =
        "bool vouch,string projectId,string projectSource";

      const announce = (schema: string, data: string) =>
        attestOnChain({
          attester: OUTSIDER,
          schema,
          refUID: ZERO_UID,
          data,
          recipient: ethers.ZeroAddress,
        });

      beforeEach(() => {
        PROJECT_VERIFY_SCHEMA.add(OTHER_SCHEMA);
      });

      afterEach(() => {
        PROJECT_VERIFY_SCHEMA.delete(OTHER_SCHEMA);
      });

      test("each is read with its own definition", async () => {
        registry.schemas = new Map([[OTHER_SCHEMA, OTHER_DEFINITION]]);
        const first = announce(VERIFY_SCHEMA, encode("giveth", "1", true, "a"));
        const second = announce(
          OTHER_SCHEMA,
          encodeAs(OTHER_DEFINITION, [false, "2", "giveth"])
        );
        const malformed = announce(OTHER_SCHEMA, encode("giveth", "3", true));

        await processBatch({
          ...ctx,
          blocks: [{ logs: [first.log, second.log, malformed.log] }],
        } as unknown as DataHandlerContext<Store>);

        const stored = (await snapshot()).attestations;
        expect(stored).toHaveLength(2);
        expect(stored).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              id: first.uid,
              project_id: "giveth-1",
              vouch: true,
              comment: "a",
            }),
            expect.objectContaining({
              id: second.uid,
              project_id: "giveth-2",
              vouch: false,
              comment: null,
            }),
          ])
        );
        // Data laid out for the first schema is malformed for the second.
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain(malformed.uid);
        expect(warnings[0]).toContain(`schema ${OTHER_SCHEMA}`);
      });

      test("one that is not a project verification schema fails its attestations only", async () => {
        const definition =
          "uint32 projectId,bool isVerified,string organisation";
        registry.schemas = new Map([[OTHER_SCHEMA, definition]]);

        const uid = await attest(
          OUTSIDER,
          ZERO_UID,
          encode("giveth", "1", true)
        );
        const before = await snapshot();
        expect(before.attestations).toMatchObject([{ id: uid }]);

        const { log } = announce(
          OTHER_SCHEMA,
          encodeAs(definition, [7, true, "giveth"])
        );
        const failure: Error = await processAttest(ctx, log).catch((e) => e);

        expect(failure.message).toContain(
          "check PROJECT_VERIFY_ATTESTATION_SCHEMA"
        );
        expect(failure.message).toContain(OTHER_SCHEMA);
        expect(failure.message).not.toContain(VERIFY_SCHEMA);
        expect(await snapshot()).toEqual(before);
        expect(warnings).toEqual([]);
      });
    });

    test("a project key of exactly the limit is stored", async () => {
      const projectId = incompressible(
        MAX_PROJECT_KEY_BYTES - "giveth-".length
      );
      const key = `giveth-${projectId}`;
      expect(Buffer.byteLength(key, "utf8")).toBe(MAX_PROJECT_KEY_BYTES);

      const uid = await attest(
        OUTSIDER,
        ZERO_UID,
        encode("giveth", projectId, true)
      );

      const state = await snapshot();
      expect(state.attestations).toEqual([
        {
          id: uid,
          vouch: true,
          comment: "",
          project_id: key,
          attestor_id: OUTSIDER.toLowerCase(),
          organisation_id: ZERO_UID,
        },
      ]);
      expect(state.counters).toEqual([
        { id: `${key}-${ZERO_UID}-vouch`, vouch: true, count: 1 },
      ]);
      expect(state.projects).toEqual([
        { id: key, total_vouches: 1, total_flags: 0, total_attests: 1 },
      ]);
      expect(warnings).toEqual([]);
    });

    test("a project key one byte over the limit is skipped", async () => {
      const projectId = incompressible(
        MAX_PROJECT_KEY_BYTES - "giveth-".length + 1
      );
      expect(Buffer.byteLength(`giveth-${projectId}`, "utf8")).toBe(
        MAX_PROJECT_KEY_BYTES + 1
      );
      const before = await snapshot();

      await attest(OUTSIDER, ZERO_UID, encode("giveth", projectId, true));

      expect(await snapshot()).toEqual(before);
      expect(warnings).toHaveLength(1);
    });

    // The handler stores source "rf4" as "rf" and turns "rf4-" in the project
    // id into "rf-", so the stored key is two bytes shorter than the attested
    // one. The limit applies to the stored key.
    describe("an rf4 project key", () => {
      // An rf4 attestation whose stored key is exactly `storedBytes` long.
      const rf4 = (storedBytes: number) => {
        const tail = incompressible(storedBytes - "rf-rf-".length);
        const projectId = `rf4-${tail}`;
        const storedKey = `rf-rf-${tail}`;
        expect(Buffer.byteLength(storedKey, "utf8")).toBe(storedBytes);
        expect(Buffer.byteLength(`rf4-${projectId}`, "utf8")).toBe(
          storedBytes + 2
        );
        return { projectId, storedKey };
      };

      test.each([
        ["over the limit as attested but under it as stored", -1],
        ["of exactly the limit as stored", 0],
      ])("%s is stored", async (_name, offset) => {
        const { projectId, storedKey } = rf4(MAX_PROJECT_KEY_BYTES + offset);

        const uid = await attest(
          OUTSIDER,
          ZERO_UID,
          encode("rf4", projectId, true)
        );

        const state = await snapshot();
        expect(state.attestations).toEqual([
          {
            id: uid,
            vouch: true,
            comment: "",
            project_id: storedKey,
            attestor_id: OUTSIDER.toLowerCase(),
            organisation_id: ZERO_UID,
          },
        ]);
        expect(state.counters).toEqual([
          { id: `${storedKey}-${ZERO_UID}-vouch`, vouch: true, count: 1 },
        ]);
        expect(state.projects).toEqual([
          { id: storedKey, total_vouches: 1, total_flags: 0, total_attests: 1 },
        ]);
        expect(warnings).toEqual([]);
      });

      test("one byte over the limit as stored is skipped", async () => {
        const { projectId } = rf4(MAX_PROJECT_KEY_BYTES + 1);
        const before = await snapshot();

        await attest(OUTSIDER, ZERO_UID, encode("rf4", projectId, true));

        expect(await snapshot()).toEqual(before);
        expect(warnings).toHaveLength(1);
      });
    });

    test("a long comment is kept", async () => {
      const comment = "c".repeat(20_000);
      await attest(OUTSIDER, ZERO_UID, encode("giveth", "1", true, comment));

      expect((await snapshot()).attestations).toMatchObject([{ comment }]);
    });

    test("an RPC failure is not swallowed", async () => {
      rpcFailure = new Error("rpc unavailable");
      const { log } = attestOnChain({
        attester: OUTSIDER,
        schema: VERIFY_SCHEMA,
        refUID: ZERO_UID,
        data: encode("giveth", "1", true),
        recipient: ethers.ZeroAddress,
      });

      await expect(processAttest(ctx, log)).rejects.toThrow("rpc unavailable");
    });

    // The schema comes from the node and is the same for every attestation of
    // it: a failure to get or to read it says nothing about this attestation.
    describe("a schema that cannot be read", () => {
      // Undecodable on purpose: were these failures mistaken for bad input,
      // the attestation would be skipped.
      const announce = (data = encode("giveth", "1", true)) =>
        attestOnChain({
          attester: OUTSIDER,
          schema: VERIFY_SCHEMA,
          refUID: ZERO_UID,
          data,
          recipient: ethers.ZeroAddress,
        });

      test.each([
        [
          "a failed getSchema call",
          () => (registry.failure = new Error("schema rpc unavailable")),
          "schema rpc unavailable",
        ],
        [
          "a schema the node does not have",
          () => (registry = { schema: "", returnedUid: ZERO_UID }),
          "Schema registry returned schema",
        ],
        [
          "the record of another schema",
          () => (registry.returnedUid = ORG_ID),
          "Schema registry returned schema",
        ],
        [
          "a schema text that cannot be parsed",
          () => (registry.schema = "not a schema!!"),
          "PROJECT_VERIFY_ATTESTATION_SCHEMA",
        ],
      ])(
        "%s fails the batch instead of being skipped",
        async (_name, breakRegistry, message) => {
          for (const data of [encode("giveth", "1", true), "0x"]) {
            const { log } = announce(data);
            breakRegistry();
            const before = await snapshot();

            await expect(processAttest(ctx, log)).rejects.toThrow(message);

            expect(await snapshot()).toEqual(before);
            expect(warnings).toEqual([]);
          }
        }
      );

      test("the attestation is processed once the schema can be read", async () => {
        const { uid, log } = announce();
        registry.failure = new Error("schema rpc unavailable");
        await expect(processAttest(ctx, log)).rejects.toThrow();

        registry.failure = undefined;
        await processAttest(ctx, log);

        expect((await snapshot()).attestations).toMatchObject([
          { id: uid, project_id: "giveth-1" },
        ]);
      });
    });

    describe("a node answer that is not the announced attestation", () => {
      const announce = () =>
        attestOnChain({
          attester: OUTSIDER,
          schema: VERIFY_SCHEMA,
          refUID: ZERO_UID,
          data: encode("giveth", "1", true),
          recipient: ethers.ZeroAddress,
        });

      test.each([
        [
          "an attestation the node does not have",
          (uid: string) => chain.delete(uid),
        ],
        [
          "an attestation with another uid",
          (uid: string) => (chain.get(uid)!.returnedUid = ethers.id("other")),
        ],
        [
          "an attestation with another schema",
          (uid: string) => (chain.get(uid)!.schema = ORG_ID),
        ],
        [
          "an attestation with another schema and undecodable data",
          (uid: string) => {
            chain.get(uid)!.schema = ORG_ID;
            chain.get(uid)!.data = "0x";
          },
        ],
      ])(
        "%s fails the batch instead of being skipped",
        async (_name, tamper) => {
          const { uid, log } = announce();
          tamper(uid);
          const before = await snapshot();

          await expect(processAttest(ctx, log)).rejects.toThrow(
            `for attestation ${uid}`
          );

          expect(await snapshot()).toEqual(before);
          expect(warnings).toEqual([]);
        }
      );

      test("the attestation is processed once the node answers correctly", async () => {
        const { uid, log } = announce();
        const attestation = chain.get(uid)!;
        chain.delete(uid);
        await expect(processAttest(ctx, log)).rejects.toThrow();

        chain.set(uid, attestation);
        await processAttest(ctx, log);

        expect((await snapshot()).attestations).toMatchObject([
          { id: uid, project_id: "giveth-1" },
        ]);
      });
    });
  });

  describe("organisation authorizations", () => {
    const authorizeFrom = (attester: string, member: string) =>
      attestOnChain({
        attester,
        schema: ORG_ID,
        refUID: ZERO_UID,
        data: "0x",
        recipient: member,
      });

    test("one from the organisation's issuer makes a member", async () => {
      const { uid, log } = authorizeFrom(ORG_ISSUER, MEMBER_A);
      await processAttest(ctx, log);

      expect((await snapshot()).memberships).toEqual([
        {
          id: uid,
          attestor_id: MEMBER_A.toLowerCase(),
          organisation_id: ORG_ID,
        },
      ]);
    });

    test.each([
      ["an outsider", OUTSIDER],
      ["a member of the organisation", MEMBER_A],
    ])(
      "one with the organisation's schema from %s writes nothing",
      async (_name, attester) => {
        await authorize(MEMBER_A);
        const before = await snapshot();

        const { log } = authorizeFrom(attester, OUTSIDER);
        await expect(processAttest(ctx, log)).resolves.toBeUndefined();

        expect(await snapshot()).toEqual(before);
      }
    );

    test("one from the wrong issuer does not make its recipient a member", async () => {
      const { uid, log } = authorizeFrom(OUTSIDER, OUTSIDER);
      await processAttest(ctx, log);
      await attest(OUTSIDER, uid, encode("giveth", "1", true));

      expect((await snapshot()).attestations).toMatchObject([
        { attestor_id: OUTSIDER.toLowerCase(), organisation_id: ZERO_UID },
      ]);
    });
  });

  // processBatch is what the processor runs for every batch, inside the
  // batch's transaction. These tests have no such transaction: they check
  // what the batch does and whether it throws, not the rollback.
  describe("a batch of blocks", () => {
    const announce = (data: string) =>
      attestOnChain({
        attester: OUTSIDER,
        schema: VERIFY_SCHEMA,
        refUID: ZERO_UID,
        data,
        recipient: ethers.ZeroAddress,
      });

    const batch = (...blocks: Log[][]) =>
      ({
        ...ctx,
        blocks: blocks.map((logs) => ({ logs })),
      }) as unknown as DataHandlerContext<Store>;

    test.each([
      ["undecodable data", () => "0x"],
      ["an empty project id", () => encode("giveth", "", true)],
      [
        "a NUL character in the project id",
        () => encode("giveth", "1\u0000", true),
      ],
    ])(
      "a malformed attestation with %s does not stop the valid ones around it",
      async (_name, malformed) => {
        const first = announce(encode("giveth", "1", true));
        const bad = announce(malformed());
        const last = announce(encode("giveth", "2", false));

        await expect(
          processBatch(batch([first.log, bad.log], [last.log]))
        ).resolves.toBeUndefined();

        const state = await snapshot();
        expect(state.attestations.map((a: any) => a.id).sort()).toEqual(
          [first.uid, last.uid].sort()
        );
        expect(state.projects).toEqual([
          {
            id: "giveth-1",
            total_vouches: 1,
            total_flags: 0,
            total_attests: 1,
          },
          {
            id: "giveth-2",
            total_vouches: 0,
            total_flags: 1,
            total_attests: 1,
          },
        ]);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain(bad.uid);
      }
    );

    test("attestations and revocations are handled in order", async () => {
      const first = announce(encode("giveth", "1", true));
      const bad = announce("0xdeadbeef");
      const last = announce(encode("giveth", "2", true));
      const revocation = makeLog("Revoked", first.uid, chain.get(first.uid)!);

      await processBatch(batch([first.log], [bad.log, last.log, revocation]));

      const state = await snapshot();
      expect(state.attestations).toMatchObject([{ id: last.uid }]);
      expect(state.projects).toEqual([
        { id: "giveth-1", total_vouches: 0, total_flags: 0, total_attests: 0 },
        { id: "giveth-2", total_vouches: 1, total_flags: 0, total_attests: 1 },
      ]);
    });

    test("logs of other events are ignored", async () => {
      const before = await snapshot();
      const other = { topics: [ethers.id("Other()")], data: "0x" } as Log;

      await processBatch(batch([other]));

      expect(await snapshot()).toEqual(before);
    });

    test("an RPC failure after a skipped attestation fails the batch", async () => {
      const bad = announce("0x");
      const valid = announce(encode("giveth", "1", true));
      // The node has the malformed attestation but not the valid one.
      chain.delete(valid.uid);

      await expect(processBatch(batch([bad.log, valid.log]))).rejects.toThrow(
        `for attestation ${valid.uid}`
      );
      expect(warnings).toHaveLength(1);
    });

    test("an unavailable node fails the batch", async () => {
      const valid = announce(encode("giveth", "1", true));
      rpcFailure = new Error("rpc unavailable");

      await expect(processBatch(batch([valid.log]))).rejects.toThrow(
        "rpc unavailable"
      );
      expect(warnings).toEqual([]);
    });

    test("a database failure after a skipped attestation fails the batch", async () => {
      const bad = announce("0x");
      const valid = announce(encode("giveth", "1", true));
      const failing = {
        ...batch([bad.log, valid.log]),
        store: new Proxy(ctx.store, {
          get: (target, property) => {
            const value = Reflect.get(target, property);
            if (typeof value !== "function") return value;
            if (property !== "upsert") return value.bind(target);
            return async () => {
              throw new Error("database unavailable");
            };
          },
        }),
      } as unknown as DataHandlerContext<Store>;

      await expect(processBatch(failing)).rejects.toThrow(
        "database unavailable"
      );
      expect(warnings).toHaveLength(1);
    });
  });

  describe("database failures", () => {
    // The real store, except that upserting `entity` (any entity if omitted)
    // fails.
    const withFailingUpsert = (entity?: Function) =>
      ({
        ...ctx,
        store: new Proxy(ctx.store, {
          get: (target, property) => {
            const value = Reflect.get(target, property);
            if (typeof value !== "function") return value;
            if (property !== "upsert") return value.bind(target);
            return async (saved: unknown) => {
              const first = Array.isArray(saved) ? saved[0] : saved;
              if (!entity || first instanceof entity) {
                throw new Error("database unavailable");
              }
              return value.call(target, saved);
            };
          },
        }),
      }) as unknown as DataHandlerContext<Store>;

    const projectAttestationLog = () =>
      attestOnChain({
        attester: OUTSIDER,
        schema: VERIFY_SCHEMA,
        refUID: ZERO_UID,
        data: encode("giveth", "1", true),
        recipient: ethers.ZeroAddress,
      }).log;

    test("a failed write is not swallowed", async () => {
      await expect(
        processAttest(withFailingUpsert(), projectAttestationLog())
      ).rejects.toThrow("database unavailable");
    });

    test("a failed organisation counter write is not swallowed", async () => {
      await expect(
        processAttest(
          withFailingUpsert(OrganisationProject),
          projectAttestationLog()
        )
      ).rejects.toThrow("database unavailable");
    });

    test("a failed organisation counter write on revocation is not swallowed", async () => {
      const auth = await authorize(MEMBER_A);
      await attest(MEMBER_A, auth, encode("giveth", "1", true));
      const flag = await attest(
        OUTSIDER,
        ZERO_UID,
        encode("giveth", "1", false)
      );

      await expect(
        processRevokeLog(
          withFailingUpsert(OrganisationProject),
          makeLog("Revoked", flag, chain.get(flag)!)
        )
      ).rejects.toThrow("database unavailable");
    });

    test("a failed authorization write is not swallowed", async () => {
      const { log } = attestOnChain({
        attester: ORG_ISSUER,
        schema: ORG_ID,
        refUID: ZERO_UID,
        data: "0x",
        recipient: MEMBER_A,
      });

      await expect(
        processAttest(withFailingUpsert(AttestorOrganisation), log)
      ).rejects.toThrow("database unavailable");
    });
  });
});
