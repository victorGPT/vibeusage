const { test } = require("node:test");
const assert = require("node:assert/strict");
const { buildCopyRegistry } = require("../src/shared/copy-registry.cjs");
const { validateTranslation } = require("../scripts/validate-copy-registry.cjs");
const { mergePull, translationReview } = require("../scripts/copy-sync.cjs");

test("English-only pulls preserve local translations and skin keys", () => {
  const header = "key,module,page,component,slot,text";
  const source = header + '\nhello,shared,*,Hero,label,"New, text"\nnew,shared,*,Hero,label,New';
  const local = header + ',text_zh_CN\nhello,shared,*,Hero,label,Old,"你好，""朋友"""' +
    '\nmatrix.brand,matrix,*,Hero,title,Brand,品牌\nshared.language.switch,shared,*,Hero,label,EN,中文' +
    '\nremoved,shared,*,Hero,label,Removed,删除';
  const result = mergePull(source, local);
  assert.deepEqual(translationReview(local, result), { added: ["new"], changed: ["hello"] });
  assert.deepEqual(translationReview(result, result), { added: [], changed: [] });
  const { map } = buildCopyRegistry(result);
  assert.equal(map.get("hello").text, "New, text");
  assert.equal(map.get("hello").text_zh_CN, '你好，"朋友"');
  assert.equal(map.get("new").text_zh_CN, "");
  assert.equal(map.get("matrix.brand").text_zh_CN, "品牌");
  assert.equal(map.get("shared.language.switch").text_zh_CN, "中文");
  assert.equal(map.has("removed"), false);
  assert.equal(mergePull(source, result), result);
  assert.equal(mergePull(local, result), local);
});

test("copy registry keeps old sheets readable and handles Chinese CSV quoting", () => {
  const header = "key,module,page,component,slot,text";
  const row = 'hello,shared,*,Hero,label,"Hello, {{name}}"';
  const old = buildCopyRegistry(header+"\n"+row);
  assert.equal(old.map.get("hello").text, "Hello, {{name}}");
  const bilingual = buildCopyRegistry(header+',text_zh_CN\n'+row+',"你好，""{{name}}""\n欢迎"');
  const entry = bilingual.map.get("hello");
  assert.equal(entry.text_zh_CN, '你好，"{{name}}"\n欢迎');
  assert.equal(validateTranslation(entry), "");
  assert.match(validateTranslation(old.map.get("hello")), /missing/);
  assert.match(validateTranslation({...entry, text_zh_CN:"你好"}), /placeholder/);
  assert.match(validateTranslation({...entry, text_zh_CN:"{{name}}{{name}}"}), /placeholder/);
  for (const text of ["npx --yes vibeusage init", "/docs/api", "https://example.org"]) {
    assert.match(validateTranslation({key:"test",text,text_zh_CN:"修改"}), /command or URL/);
  }
});
