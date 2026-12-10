const SRI_LANKA = "sri_lanka";
const INDONESIA = "indonesia";
const countryDesks = {
  [SRI_LANKA]: { name: "Sri Lanka", slug: "sri-lanka", phoneCountry: "LK" },
  [INDONESIA]: { name: "Indonesia", slug: "indonesia", phoneCountry: "ID" },
};
const countryDeskIds = Object.keys(countryDesks);
const mainDesk = { crmDesk: { $nin: countryDeskIds } };

function isCountryDesk(desk) {
  return typeof desk === "string" && Object.hasOwn(countryDesks, desk);
}

function deskOf(principal, requestedDesk) {
  const desk = principal.adminRole === "owner" ? requestedDesk : principal.crmDesk;
  return isCountryDesk(desk) ? desk : null;
}

function deskFilter(desk) {
  return isCountryDesk(desk) ? { crmDesk: desk } : mainDesk;
}

module.exports = { SRI_LANKA, INDONESIA, countryDesks, countryDeskIds, mainDesk, isCountryDesk, deskOf, deskFilter };
