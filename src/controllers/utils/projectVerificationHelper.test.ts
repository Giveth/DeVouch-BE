import {
  SchemaEncoder,
  SchemaDecodedItem,
} from "@ethereum-attestation-service/eas-sdk";
import { AbiCoder, ZeroAddress, ZeroHash } from "ethers";
import {
  getSchemaIncompatibility,
  parseAttestationData,
} from "./projectVerificationHelper";

// Guards the eas-sdk decode -> zod safeParse path, which is otherwise untested.
// A shape change in SchemaEncoder.decodeData surfaces as attestations silently
// failing validation and being dropped, not as an exception - so assert on the
// safeParse outcome, not just that nothing threw.
const PROJECT_VERIFY_SCHEMA =
  "bool vouch,string projectSource,string projectId,string comment";

const decode = (comment: string): SchemaDecodedItem[] => {
  const encoder = new SchemaEncoder(PROJECT_VERIFY_SCHEMA);
  const encoded = encoder.encodeData([
    { name: "vouch", value: true, type: "bool" },
    { name: "projectSource", value: "giveth", type: "string" },
    { name: "projectId", value: "42", type: "string" },
    { name: "comment", value: comment, type: "string" },
  ]);
  return encoder.decodeData(encoded);
};

describe("parseAttestationData", () => {
  it("accepts a real encoded attestation round-tripped through eas-sdk", () => {
    const result = parseAttestationData(decode("looks legit"));

    expect(result.success).toBe(true);
    expect(result.data).toEqual({
      vouch: true,
      projectSource: "giveth",
      projectId: "42",
      comment: "looks legit",
    });
  });

  it("accepts an attestation with an empty comment", () => {
    const result = parseAttestationData(decode(""));

    expect(result.success).toBe(true);
    expect(result.data?.comment).toBe("");
  });

  it("rejects an attestation missing required fields", () => {
    const partial = decode("dropped").filter(
      (item) => item.name !== "projectId"
    );

    const result = parseAttestationData(partial);

    expect(result.success).toBe(false);
  });

  it("rejects an attestation whose vouch is not a boolean", () => {
    const wrongType = decode("dropped").map((item) =>
      item.name === "vouch"
        ? { ...item, value: { ...item.value, value: "yes" } }
        : item
    ) as SchemaDecodedItem[];

    const result = parseAttestationData(wrongType);

    expect(result.success).toBe(false);
  });
});

describe("getSchemaIncompatibility", () => {
  const COMPATIBLE = [
    "string projectSource,string projectId,bool vouch,string comment",
    "bool vouch,string projectSource,string projectId,string comment",
    "string projectSource,string projectId,bool vouch",
    "uint256 round,string projectSource,string projectId,bool vouch,string comment,string[] tags",
    "string projectSource,bytes32 projectId,bool vouch,string comment",
    "address projectSource,bytes projectId,bool vouch,bytes4 comment",
  ];

  // The schema and the field its incompatibility is about.
  const INCOMPATIBLE: [string, string][] = [
    ["", "vouch"],
    ["string projectSource,string projectId,string comment", "vouch"],
    ["string projectId,bool vouch,string comment", "projectSource"],
    ["string projectSource,bool vouch,string comment", "projectId"],
    [
      "string projectSource,string projectId,uint8 vouch,string comment",
      "vouch",
    ],
    ["string projectSource,string projectId,string vouch", "vouch"],
    ["uint256 projectSource,string projectId,bool vouch", "projectSource"],
    ["string projectSource,uint256 projectId,bool vouch", "projectId"],
    ["string projectSource,string[] projectId,bool vouch", "projectId"],
    ["string projectSource,bool projectId,bool vouch", "projectId"],
    [
      "string projectSource,string projectId,bool vouch,uint256 comment",
      "comment",
    ],
    [
      "string projectSource,string projectId,bool vouch,bool comment",
      "comment",
    ],
    ["uint32 projectId,bool isVerified,string organisation", "vouch"],
  ];

  const fieldsOf = (schema: string) => new SchemaEncoder(schema).schema;

  it.each(COMPATIBLE)("accepts %s", (schema) => {
    expect(getSchemaIncompatibility(fieldsOf(schema))).toBeUndefined();
  });

  it.each(INCOMPATIBLE)(
    "rejects %p because of its %s field",
    (schema, field) => {
      expect(getSchemaIncompatibility(fieldsOf(schema))).toContain(field);
    }
  );

  // The schema check stands in for the validation of every attestation of the
  // schema, so the two have to give the same answer. Decoded here from real
  // encoded data, of whatever type each field is.
  describe("agrees with the validation of decoded attestations", () => {
    const sample = (type: string): unknown => {
      if (type.endsWith("[]")) return [];
      if (type === "bool") return true;
      if (type === "string") return "text";
      if (type === "address") return ZeroAddress;
      if (type === "bytes") return "0x";
      if (type === "bytes32") return ZeroHash;
      if (type === "bytes4") return "0x00000000";
      // Any integer type: small enough for the narrowest one.
      return 7n;
    };

    it.each([...COMPATIBLE, ...INCOMPATIBLE.map(([schema]) => schema)])(
      "for %p",
      (schema) => {
        const encoder = new SchemaEncoder(schema);
        const types = encoder.schema.map((field) => field.type);
        const decoded = encoder.decodeData(
          AbiCoder.defaultAbiCoder().encode(types, types.map(sample))
        );

        expect(parseAttestationData(decoded).success).toBe(
          getSchemaIncompatibility(encoder.schema) === undefined
        );
      }
    );
  });
});
