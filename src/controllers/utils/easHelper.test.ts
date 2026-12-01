import { SchemaEncoder } from "@ethereum-attestation-service/eas-sdk";
import { AbiCoder, FunctionFragment, ZeroAddress, id } from "ethers";
import { decodeAttestationFields, parseSchemaFields } from "./easHelper";
import {
  getSchemaIncompatibility,
  parseAttestationData,
} from "./projectVerificationHelper";

const coder = AbiCoder.defaultAbiCoder();

// Encoded with the types ethers reads from the definition, as an attester
// would, and not with anything under test.
const encode = (definition: string, values: unknown[]) =>
  coder.encode(FunctionFragment.from(`func(${definition})`).inputs, values);

const BASE = "string projectSource,string projectId,bool vouch,string comment";

describe("parseSchemaFields", () => {
  it("reads the names and types of the fields in order", () => {
    expect(
      parseSchemaFields(`${BASE},(uint256 a)[2] extra,string[] tags`).map(
        (field) => [field.name, field.format("sighash")]
      )
    ).toEqual([
      ["projectSource", "string"],
      ["projectId", "string"],
      ["vouch", "bool"],
      ["comment", "string"],
      ["extra", "(uint256)[2]"],
      ["tags", "string[]"],
    ]);
  });

  it("reads the SDK's ipfsHash alias as bytes32", () => {
    expect(
      parseSchemaFields("ipfsHash document,bool vouch").map(
        (field) => field.type
      )
    ).toEqual(["bytes32", "bool"]);
  });

  it("reads a definition without fields", () => {
    expect(parseSchemaFields("")).toEqual([]);
  });

  // The definitions the SDK's SchemaEncoder refuses are refused as well.
  it.each(["not a schema!!", "uint7 x", "uint257 x", "bytes33 x", "string"])(
    "agrees with the SDK on whether %p is a schema",
    (definition) => {
      const parses = (parse: () => unknown) => {
        try {
          parse();
          return true;
        } catch {
          return false;
        }
      };

      expect(parses(() => parseSchemaFields(definition))).toBe(
        parses(() => new SchemaEncoder(definition))
      );
    }
  );
});

describe("decodeAttestationFields", () => {
  // Every definition the SDK decodes correctly, with data for it: the
  // project verification read from the fields decoded here has to be the one
  // read from the SDK's decoding, which this replaced.
  const SUPPORTED: [string, string, unknown[]][] = [
    // The definition of every project verification schema in use.
    ["the schema in use", BASE, ["giveth", "1", true, "fine"]],
    ["an empty comment", BASE, ["Giveth", " 1 ", false, ""]],
    [
      "the fields in another order",
      "bool vouch,string comment,string projectId,string projectSource",
      [true, "fine", "1", "giveth"],
    ],
    [
      "no comment field",
      "string projectSource,string projectId,bool vouch",
      ["giveth", "1", true],
    ],
    [
      "additional fields",
      `uint256 round,${BASE},address reviewer,string[] tags,int8 i,bytes blob`,
      [2n ** 200n, "giveth", "1", true, "fine", ZeroAddress, ["a"], -3, "0x12"],
    ],
    [
      "additional tuples and arrays",
      `(uint256 a,string b) meta,${BASE},(uint256 a)[] list,string[2] pair,uint256[2][] grid`,
      [[1n, "x"], "giveth", "1", true, "fine", [[1n], [2n]], ["a", "b"], []],
    ],
    [
      "a field name used twice",
      "string projectId,string projectSource,bool vouch,string projectId",
      ["first", "giveth", true, "last"],
    ],
    [
      "a bytes32 project id",
      "string projectSource,bytes32 projectId,bool vouch,string comment",
      ["giveth", id("project"), true, ""],
    ],
    [
      "an ipfsHash project id",
      "string projectSource,ipfsHash projectId,bool vouch",
      ["giveth", id("document"), true],
    ],
    [
      "address, bytes and bytes4 fields",
      "address projectSource,bytes projectId,bool vouch,bytes4 comment",
      [
        "0x52908400098527886E0F7030069857D2E4169EE7",
        "0x1234",
        false,
        "0xdeadbeef",
      ],
    ],
  ];

  it.each(SUPPORTED)(
    "reads the same project verification as the SDK from %s",
    (_name, definition, values) => {
      const data = encode(
        definition.replace(/ipfsHash (\S+)/g, "bytes32 $1"),
        values
      );
      const fields = parseSchemaFields(definition);

      expect(getSchemaIncompatibility(fields)).toBeUndefined();
      const decoded = decodeAttestationFields(fields, data);
      expect(decoded).toBeDefined();

      const read = parseAttestationData(decoded!);
      expect(read.success).toBe(true);
      expect(read).toEqual(
        parseAttestationData(new SchemaEncoder(definition).decodeData(data))
      );
    }
  );

  it("keeps the last field of a name", () => {
    const definition =
      "string projectId,string projectSource,bool vouch,string projectId";
    const read = parseAttestationData(
      decodeAttestationFields(
        parseSchemaFields(definition),
        encode(definition, ["first", "giveth", true, "last"])
      )!
    );

    expect(read.data).toMatchObject({ projectId: "last" });
  });

  // Well-formed data the SDK threw on or decoded with other types.
  it.each([
    ["(uint256 a)[2] extra", [[[1n], [2n]]]],
    ["(uint256[2] a) extra", [[[1n, 2n]]]],
    ["(uint256[] a) extra", [[[1n, 2n]]]],
    ["(uint256 a)[][] extra", [[[[1n]], [[2n]]]]],
    ["(string[] a)[] extra", [[[["x"]]]]],
    ["((uint256 a)[] inner) extra", [[[[1n], [2n]]]]],
  ])("reads the project's fields next to %p", (extra, extraValues) => {
    for (const [definition, values] of [
      [`${BASE},${extra}`, ["giveth", "1", true, "fine", ...extraValues]],
      [`${extra},${BASE}`, [...extraValues, "giveth", "1", true, "fine"]],
    ] as [string, unknown[]][]) {
      const decoded = decodeAttestationFields(
        parseSchemaFields(definition),
        encode(definition, values)
      );

      expect(parseAttestationData(decoded!).data).toEqual({
        projectSource: "giveth",
        projectId: "1",
        vouch: true,
        comment: "fine",
      });
    }
  });

  it.each(["0x", "0xdeadbeef", id("garbage") + id("more").slice(2)])(
    "has no fields for the malformed data %p",
    (data) => {
      expect(
        decodeAttestationFields(parseSchemaFields(BASE), data)
      ).toBeUndefined();
    }
  );

  // ethers reports these only when the value is read.
  it.each([
    ["at the top level", "string extra", "bytes extra", "0xff"],
    [
      "in a tuple",
      "(uint256 a,string b) e",
      "(uint256 a,bytes b) e",
      [1n, "0xff"],
    ],
    ["in an array", "string[] e", "bytes[] e", ["0x6f6b", "0xff"]],
    [
      "in a nested array",
      "string[][] e",
      "bytes[][] e",
      [["0x6f6b"], ["0xff"]],
    ],
    ["in an array of tuples", "(string s)[] e", "(bytes s)[] e", [["0xff"]]],
  ])(
    "has no fields for a string that is not UTF-8 %s",
    (_name, field, bytesField, value) => {
      const data = encode(
        `bytes projectSource,bytes projectId,bool vouch,bytes comment,${bytesField}`,
        ["0x67", "0x31", true, "0x", value]
      );

      expect(
        decodeAttestationFields(parseSchemaFields(`${BASE},${field}`), data)
      ).toBeUndefined();
    }
  );
});
