const test = require("node:test");
const assert = require("node:assert/strict");
const { assessPassword, getPasswordIdentity, sanitizePasswordInput } = require("../src/domain/passwordStrength");

test("rejects account identifiers, predictable passwords, and byte overflow", () => {
  const identity = getPasswordIdentity({ alias: "River.Customer", email: "contact.user@example.com", name_first: "María", name_last: "Santos" });
  assert.match(assessPassword("River.Customer", identity).error, /username/);
  assert.match(assessPassword("RIVER-customer.2026!", identity).error, /username/);
  assert.match(assessPassword("contact.user!9876", identity).error, /username/);
  assert.match(assessPassword("MariaSantos-2026", identity).error, /name/);
  assert.match(assessPassword("coldairact2026!!!", identity).error, /Cold Air/);
  assert.match(assessPassword("password1234567890").error, /common/);
  assert.match(assessPassword("CorrectHorseBatteryStaple!29").error, /common/);
  assert.match(assessPassword("123456789qwertyABC!").error, /sequences/);
  assert.match(assessPassword("Aa1!Aa1!Aa1!").error, /repeated/);
  assert.match(assessPassword("Qv7#h2A").error, /8 characters/);
  assert.match(assessPassword("Nüage plissé écume cristal\n").error, /line breaks/);
  assert.match(assessPassword("é".repeat(37)).error, /72 bytes/);
});

test("accepts strong passwords without spaces and long generated passwords", () => {
  const generated = "n8%Wf4@j7*Qm9-yL!wxYyPXrd+cJz9Q7NfYFsqXChsux5k6CNpLut#2@Hx^mwSXc";
  assert.equal(assessPassword("PlanetVelvet7DriftCopper#").error, "");
  assert.equal(assessPassword("NüagePlisséÉcumeCristal3!").error, "");
  assert.match(assessPassword("Planet velvet 7 drift copper#").error, /spaces/);
  assert.equal(sanitizePasswordInput("Planet velvet 7 drift copper#", "OldPass123!"), "OldPass123!");
  assert.equal(assessPassword(generated).label, "Excellent");
  assert.equal(assessPassword(generated.padEnd(72, "a")).error, "");
  assert.match(assessPassword(generated.padEnd(73, "a")).error, /72 bytes/);
});

test("requires each character type and accepts an unpredictable eight-character password", () => {
  assert.match(assessPassword("f9#qp4$m").error, /uppercase/);
  assert.match(assessPassword("F9#QP4$M").error, /lowercase/);
  assert.match(assessPassword("fw#Qpz$m").error, /number/);
  assert.match(assessPassword("f9Qp4rmA").error, /symbol/);
  assert.match(assessPassword("Password1!").error, /common/);
  assert.deepEqual(assessPassword("f9#Qp4$m"), { score: 3, label: "Strong", error: "" });
});
