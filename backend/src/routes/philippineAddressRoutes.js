const express = require("express");

const router = express.Router();

const getDirectory = () => require("../domain/philippineAddressDirectory.json");
const getRows = (directory, table, code) => {
  const entries = directory[table];
  const key = directory.codeAliases[code] || code;
  return Object.hasOwn(entries, key) ? entries[key] : [];
};

const sendLocations = (res, rows, format) => {
  res.set("Cache-Control", "public, max-age=3600, s-maxage=86400");
  res.removeHeader("Pragma");
  res.removeHeader("Expires");
  res.json(rows.map(format));
};
const toLocation = ([code, name]) => ({ code, name });
const toLocality = ([code, name, isCity]) => ({ code, name, isCity, isMunicipality: !isCity });

router.get("/regions", (_req, res) => sendLocations(res, getDirectory().regions, toLocation));

router.get("/regions/:code/provinces", (req, res) => {
  const directory = getDirectory();
  sendLocations(res, getRows(directory, "provinces", req.params.code), toLocation);
});

router.get("/regions/:code/cities-municipalities", (req, res) => {
  const directory = getDirectory();
  const groups = getRows(directory, "provinces", req.params.code);
  sendLocations(res, groups.flatMap(([code]) => getRows(directory, "localities", code)), toLocality);
});

router.get("/provinces/:code/cities-municipalities", (req, res) => {
  const directory = getDirectory();
  sendLocations(res, getRows(directory, "localities", req.params.code), toLocality);
});

router.get("/cities-municipalities", (_req, res) => {
  const directory = getDirectory();
  sendLocations(res, Object.values(directory.localities).flat(), toLocality);
});

router.get("/cities-municipalities/:code/barangays", (req, res) => {
  const directory = getDirectory();
  sendLocations(res, getRows(directory, "barangays", req.params.code), toLocation);
});

module.exports = router;
