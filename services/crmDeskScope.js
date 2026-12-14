const SRI_LANKA = "sri_lanka";
const INDONESIA = "indonesia";
const SRI_LANKA_REPORTS = "crm_sri_lanka_reports";
const SRI_LANKA_ASSIGN = "crm_sri_lanka_assign";
const SRI_LANKA_LEAD_DATA = "crm_sri_lanka_lead_data";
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

function canViewDeskReports(principal, requestedDesk) {
  return requestedDesk === SRI_LANKA && principal?.adminRole === "manager" && principal.permissions?.includes(SRI_LANKA_REPORTS) === true;
}

function canAssignSriLankaLeads(principal, requestedDesk) {
  return requestedDesk === SRI_LANKA && (principal?.adminRole === "owner" ||
    (principal?.adminRole === "manager" && principal.permissions?.includes(SRI_LANKA_ASSIGN) === true));
}

function canManageSriLankaLeadData(principal, requestedDesk) {
  return requestedDesk === SRI_LANKA && (principal?.adminRole === "owner" ||
    (principal?.adminRole === "manager" && principal.permissions?.includes(SRI_LANKA_LEAD_DATA) === true));
}

function deskFilter(desk) {
  return isCountryDesk(desk) ? { crmDesk: desk } : mainDesk;
}

module.exports = { SRI_LANKA, INDONESIA, SRI_LANKA_REPORTS, SRI_LANKA_ASSIGN, SRI_LANKA_LEAD_DATA, countryDesks, countryDeskIds, mainDesk, isCountryDesk, deskOf, deskFilter, canViewDeskReports, canAssignSriLankaLeads, canManageSriLankaLeadData };
