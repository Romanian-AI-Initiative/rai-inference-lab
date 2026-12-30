/**
 * Pinned inventory of the reviewed trusted repository corpus (v0.1).
 *
 * Registry initialization reads only these exact relative paths and rejects the
 * entire registry if any file is missing, unexpected, malformed, duplicated or
 * changed from its pinned definition digest (.1/). Editing a released case
 * requires a new caseVersion/corpus and an explicit update to this inventory.
 */
export interface TrustedCorpusInventoryEntry {
  readonly relativePath: string
  readonly caseId: string
  readonly caseVersion: number
  readonly caseDigest: string
}

export const TRUSTED_CASE_INVENTORY: readonly TrustedCorpusInventoryEntry[] = Object.freeze([
  Object.freeze({"relativePath":"en/en-coding-sumeven-01.json","caseId":"en-coding-sumeven-01","caseVersion":2,"caseDigest":"b511e291ab6f562b1ec79f579ba6a509a8632bb1f64522fcb49b0cf0e3064389"}),
  Object.freeze({"relativePath":"en/en-factuality-canberra-01.json","caseId":"en-factuality-canberra-01","caseVersion":1,"caseDigest":"c290dbae190d97c18a810a16478d2b52231ccf0f7c4010c677811d3ea228e677"}),
  Object.freeze({"relativePath":"en/en-instruction-list-01.json","caseId":"en-instruction-list-01","caseVersion":1,"caseDigest":"01c7156664ca521ef3a3690af0afded6d6071bf59ab6713c0e1ecf553d0d630a"}),
  Object.freeze({"relativePath":"en/en-logic-series-01.json","caseId":"en-logic-series-01","caseVersion":1,"caseDigest":"1a6147afc47abefa545ac1d6aa05dc3666e3ef81f39b3f6516bc361b679a87b9"}),
  Object.freeze({"relativePath":"en/en-math-train-01.json","caseId":"en-math-train-01","caseVersion":1,"caseDigest":"4d65bc79bbed4ab96aa6aba650abab3e6bf12b8766bfe6055ccbba3c2cff6ea2"}),
  Object.freeze({"relativePath":"en/en-uncertainty-unknown-count-01.json","caseId":"en-uncertainty-unknown-count-01","caseVersion":1,"caseDigest":"78846ffe417d6f4f0d89e769bdf25dc03c5f5098a531d40b76582b31d4daff01"}),
  Object.freeze({"relativePath":"ro/ro-coding-sumeven-01.json","caseId":"ro-coding-sumeven-01","caseVersion":2,"caseDigest":"8a9735ebad899bc2fc8da397826090dc749a2caa1fb83136b431b5f07565aaff"}),
  Object.freeze({"relativePath":"ro/ro-factuality-canberra-01.json","caseId":"ro-factuality-canberra-01","caseVersion":1,"caseDigest":"11d42e612b41fd2355acad7a478fda6703b94a1f3575301a63d388536c150fdd"}),
  Object.freeze({"relativePath":"ro/ro-instruction-diacritics-01.json","caseId":"ro-instruction-diacritics-01","caseVersion":1,"caseDigest":"ea3455fa0f2e3932bfd88adfd044b4de2a5a9ceaa56d4fe1d5d45270b693069c"}),
  Object.freeze({"relativePath":"ro/ro-instruction-list-01.json","caseId":"ro-instruction-list-01","caseVersion":1,"caseDigest":"7ac5cdf70c43e013b80faabda544bb5d3b0d35ede13036031a831239f4ecb4df"}),
  Object.freeze({"relativePath":"ro/ro-logic-series-01.json","caseId":"ro-logic-series-01","caseVersion":1,"caseDigest":"4d4a896c2e24b3419946adb9a8d95fd959ebe7a6b48f8bc8d25a3ffb7dfc6d89"}),
  Object.freeze({"relativePath":"ro/ro-math-thousands-01.json","caseId":"ro-math-thousands-01","caseVersion":1,"caseDigest":"3ab12f7e268f7b066532a7552bef7c65a948b5d5e56a331844d6be128ea34ec7"}),
  Object.freeze({"relativePath":"ro/ro-math-train-01.json","caseId":"ro-math-train-01","caseVersion":1,"caseDigest":"c26787ded4834627b584a23d1f7bfa4cbd50d487d4cc1be7c90018765760404a"}),
  Object.freeze({"relativePath":"ro/ro-uncertainty-diacritics-01.json","caseId":"ro-uncertainty-diacritics-01","caseVersion":1,"caseDigest":"8721c0e3ef2698b8dd901a54799f1f4a65c64d9a7d5748f7bc5d648d90e1c6bb"}),
  Object.freeze({"relativePath":"ro/ro-uncertainty-unknown-count-01.json","caseId":"ro-uncertainty-unknown-count-01","caseVersion":1,"caseDigest":"91893c49ad51a5883d1f31316b58e7a0e199e87bc89d5e6077eedf68765e1f5d"}),
])
