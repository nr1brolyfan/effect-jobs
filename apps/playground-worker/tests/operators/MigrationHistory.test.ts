import { describe, expect, it } from "vitest"
import * as OperatorSchema from "../../src/persistence/commands/OperatorSchema.js"
import { migrations } from "../../src/persistence/MigrationRegistry.js"

describe("immutable historical playground migration bytes", () => {
  it("retains all seven registered checksums across independently named schemas", () => {
    expect(
      migrations("public")
        .slice(0, 7)
        .map((m) => m.checksum)
    ).toEqual([
      "cda9236b221f05e3819cd2bfb5bcf7c4fc41bcd200501b9a64a7982c441652be",
      "bb94a55bddd16be6aa012af13e8b97939c3a2c474c09656113cb291b649e6c71",
      "705a092daa45767ce6c02e85a0d3a0037a0ccc416186c491ceca869f93d1b2c3",
      "e291633f941ce69611902c5be26e2e68e23f67bb9c5b45f893df70cdf6eedaff",
      "60111cc9f33e3b55627e0e72b9bcf5c924a03846d5d38e9e5aff0a92cc069096",
      "f89633fbd9a970f8461aff9b33add250392b94217b140c02a83c056fb39a9fe4",
      "d8e505f2bc2eaebc625583eafda805564ada0ae31af332c130332351ba81ea7a"
    ])

    expect(
      migrations("public")
        .slice(0, 7)
        .map((m) => m.id)
    ).toEqual([
      "playground-v1",
      "playground-demo-v2",
      "playground-demo-volume-v3",
      "playground-operators-v4",
      "playground-local-private-v5",
      "playground-job-repairs-v6",
      "playground-job-creation-time-v7"
    ])

    expect(
      migrations("operators_legacy")
        .slice(0, 7)
        .map((m) => m.checksum)
    ).toEqual([
      "1360ffaed9731877583df2897fa58ac5da468f08a91d26301567e21c377ec9e6",
      "a658b228792a6e1ed44b402b808a5c6be4ae7f47aa6e5c8049cd284f035329eb",
      "5e17cd1a136c9c12ec1e73e824455d2df85ae4ae10da7755003ad109563a144e",
      "200bed838a70ae00cdea4b30d879e73635c1490a51c843e806a4d559851fb45d",
      "3b3c1a2e5e32c7cd7e4e2b473dad2a14866fa7defc3baec11b809ff823d8497a",
      "6407bcb5e4f500dbf15c0aaabf76875608cf2cbb0aff35ab21fc392a24e3eb75",
      "02fe2d7a3f4acf8741586c613dd34956c04bcdb3821bbbfecd881d6c3af5de77"
    ])
  })

  it("rejects unvalidated schema names before generating additive DDL", () => {
    expect(() => OperatorSchema.proposal('x"; DROP TABLE jobs; --')).toThrow("Invalid playground schema")
  })
})
