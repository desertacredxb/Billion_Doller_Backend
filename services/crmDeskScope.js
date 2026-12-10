const SRI_LANKA = "sri_lanka";
const mainDesk = { crmDesk: { $ne: SRI_LANKA } };

function deskOf(principal, requestedDesk) {
  if (principal.adminRole === "owner") return requestedDesk === SRI_LANKA ? SRI_LANKA : null;
  return principal.crmDesk === SRI_LANKA ? SRI_LANKA : null;
}

function deskFilter(desk) {
  return desk === SRI_LANKA ? { crmDesk: SRI_LANKA } : mainDesk;
}

module.exports = { SRI_LANKA, mainDesk, deskOf, deskFilter };
