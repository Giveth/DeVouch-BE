import { SchemaEncoder } from "@ethereum-attestation-service/eas-sdk";
import { getSchemaMisreading } from "./easHelper";

// The SDK decodes with the types it rebuilt from the schema definition. These
// pin which definitions it rebuilds as written, with the installed SDK.
describe("getSchemaMisreading", () => {
  const BASE =
    "string projectSource,string projectId,bool vouch,string comment";

  const misreadingOf = (definition: string) =>
    getSchemaMisreading(definition, new SchemaEncoder(definition).schema);

  it.each([
    // The definition of every project verification schema in use.
    BASE,
    "",
    "bool vouch,string projectId,string projectSource",
    `${BASE},uint256 round,address reviewer,bytes32 hash,bytes blob,int8 i,uint x`,
    `${BASE},string[] tags,string[2] pair,uint256[][] grid,address[2][] cells`,
    `${BASE},(uint256 a) one,tuple(uint256 a,string b) two`,
    `${BASE},(uint256 a)[] list,((uint256 a) inner,string b) nested`,
    `${BASE},ipfsHash document`,
    "string projectSource,bytes32 projectId,bool vouch",
  ])("finds nothing wrong with %p", (definition) => {
    expect(misreadingOf(definition)).toBeUndefined();
  });

  it.each([
    ["(uint256 a)[2] extra", "(uint256)[2]"],
    ["(uint256 a,string b)[2] extra", "(uint256,string)[2]"],
    ["(uint256 a)[][] extra", "(uint256)[][]"],
    ["(uint256 a)[2][] extra", "(uint256)[2][]"],
    ["(uint256[] a) extra", "(uint256[])"],
    ["(uint256[2] a) extra", "(uint256[2])"],
    ["(string[] a)[] extra", "(string[])[]"],
  ])("reports %p, which the SDK does not read as %s", (extra, type) => {
    for (const definition of [`${BASE},${extra}`, `${extra},${BASE}`]) {
      const misreading = misreadingOf(definition);

      expect(misreading).toContain(`instead of ${type}`);
      expect(misreading).toContain('"extra"');
    }
  });

  it("reports a field count that differs", () => {
    expect(
      getSchemaMisreading(BASE, new SchemaEncoder("bool vouch").schema)
    ).toContain("reads 1 fields where it has 4");
  });
});
