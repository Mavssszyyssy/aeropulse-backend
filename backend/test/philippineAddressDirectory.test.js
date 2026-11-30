const test = require("node:test");
const assert = require("node:assert/strict");
const directory = require("../src/domain/philippineAddressDirectory.json");
const routes = require("../src/routes/philippineAddressRoutes");
const { validatePostalCodeForAddress } = require("../src/utils/postalCodeValidation");
const { isKnownServiceArea } = require("../src/domain/branchInputValidation");
const { validateHumanText } = require("../src/domain/textFieldValidation");

test("all PSA cities, municipalities and barangays are reachable and valid in address forms", () => {
  assert.equal(directory.asOf, "2026-09-30");
  assert.equal(directory.regions.length, 18);
  let groupCount = 0;
  let cities = 0;
  let municipalities = 0;
  let barangayCount = 0;
  const localityCodes = new Set();
  const barangayCodes = new Set();

  const verifyName = (name) => {
    assert.equal(isKnownServiceArea(name), true, name);
    assert.equal(validateHumanText(name, { max: 100, kind: "location" }), "", name);
  };
  for (const [regionCode, region] of directory.regions) {
    verifyName(region);
    const provinces = directory.provinces[regionCode];
    assert.ok(provinces.length, region);
    for (const [provinceCode, province] of provinces) {
      groupCount++;
      verifyName(province);
      const localities = directory.localities[provinceCode];
      assert.ok(localities.length, province);
      for (const [localityCode, locality, isCity] of localities) {
        verifyName(locality);
        const zipError = validatePostalCodeForAddress({ region, province, city: locality, postalCode: "1000" });
        assert.doesNotMatch(zipError, /selected city, province, and region/i, locality);
        assert.equal(localityCodes.has(localityCode), false, locality);
        localityCodes.add(localityCode);
        if (isCity) cities++;
        else municipalities++;
        const barangays = directory.barangays[localityCode];
        assert.ok(barangays.length, locality);
        for (const [barangayCode, barangay] of barangays) {
          verifyName(barangay);
          assert.equal(barangayCodes.has(barangayCode), false, barangay);
          barangayCodes.add(barangayCode);
          barangayCount++;
        }
      }
    }
  }
  // NCR, Isabela City and the Special Geographic Area are address groups.
  assert.deepEqual([groupCount - 3, cities, municipalities, barangayCount], [82, 149, 1493, 42010]);
  assert.equal(isKnownServiceArea("ssd sd"), false);
});

test("public address lookups support current and legacy codes", async () => {
  const get = (url) => new Promise((resolve, reject) => {
    const headers = {};
    routes.handle({ method: "GET", url, headers: {} }, {
      set(name, value) { headers[name] = value; },
      removeHeader(name) { delete headers[name]; },
      json(rows) {
        assert.match(headers["Cache-Control"], /public/);
        resolve(rows);
      },
    }, (error) => reject(error || new Error(`Route did not match: ${url}`)));
  });

  const regions = await get("/regions/");
  const negros = regions.find((region) => region.name === "Negros Island Region (NIR)");
  assert.equal(regions.length, 18);
  const provinces = await get(`/regions/${negros.code}/provinces/`);
  const occidental = provinces.find((province) => province.name === "Negros Occidental");
  assert.ok((await get(`/provinces/${occidental.code}/cities-municipalities/`))
    .some((city) => city.name === "City of Bacolod"));
  const ncr = await get("/regions/130000000/cities-municipalities/");
  assert.equal(ncr.length, 17);
  assert.ok(ncr.some((city) => city.name === "City of Parañaque" && city.isCity));
  const barangays = await get("/cities-municipalities/137604000/barangays/");
  assert.equal(barangays.length, 16);
  assert.ok(barangays.some((barangay) => barangay.name === "Santo Niño"));
  assert.deepEqual(await get("/cities-municipalities/1381000000/barangays/"), barangays);
});
