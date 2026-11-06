/**
 * What the selected site actually deploys, read from the Gateway:
 *   site.deviceGroups[] -> apSerialNumbers + profileId
 *   profile.radioIfList[].serviceId -> the WLANs broadcast at the site
 *   service.aaaPolicyId / service.defaultTopology -> its RADIUS policy and VLAN
 *
 * Returns null when no OS ONE site is selected (Gateway-wide scope) or the site
 * cannot be read — callers then check the whole Gateway and say so in evidence.
 */

import { fetchXcc } from '../../validationEngine/xccClient.js';

function toArray(val) {
  return Array.isArray(val?.data) ? val.data : Array.isArray(val) ? val : [];
}

export async function resolveSiteScope(opts) {
  const siteId = opts?.siteId && !String(opts.siteId).startsWith('xiq:') ? opts.siteId : null;
  if (!siteId) return null;
  let site;
  try {
    site = await fetchXcc(`/v3/sites/${encodeURIComponent(siteId)}`, opts);
  } catch {
    return null;
  }
  if (!site || typeof site !== 'object') return null;

  const groups = toArray(site.deviceGroups);
  const apSerials = new Set(groups.flatMap((g) => g.apSerialNumbers ?? []).filter(Boolean));
  const serviceIds = new Set(groups.flatMap((g) => g.serviceIDs ?? []).filter(Boolean));
  const topologyIds = new Set(groups.flatMap((g) => g.topologyIDs ?? []).filter(Boolean));
  const aaaPolicyIds = new Set([site.aaaPolicyId].filter(Boolean));

  const profileIds = [...new Set(groups.map((g) => g.profileId).filter(Boolean))];
  const profiles = await Promise.all(
    profileIds.map((id) =>
      fetchXcc(`/v3/profiles/${encodeURIComponent(id)}`, opts).catch(() => null)
    )
  );
  for (const p of profiles) {
    if (!p) continue;
    for (const r of toArray(p.radioIfList)) if (r?.serviceId) serviceIds.add(String(r.serviceId));
    for (const w of toArray(p.wiredIfList)) if (w?.serviceId) serviceIds.add(String(w.serviceId));
    for (const t of [...toArray(p.referencedTopologyIDs), ...toArray(p.additionalTopologyIDs)]) {
      if (t) topologyIds.add(String(t));
    }
  }

  return {
    siteId,
    siteName: site.siteName ?? site.name ?? siteId,
    apSerials,
    serviceIds,
    topologyIds,
    aaaPolicyIds,
  };
}

/** Narrow services to the site, and add each kept service's policy and VLAN to the scope. */
export function scopeServices(services, scope) {
  const all = toArray(services);
  if (!scope) return all;
  const kept = all.filter((s) => scope.serviceIds.has(String(s.id)));
  for (const s of kept) {
    const policy = s.aaaPolicyId ?? s.aaaPolicy ?? s.aaaProfileId;
    if (policy) scope.aaaPolicyIds.add(String(policy));
    const topo = s.defaultTopology ?? s.topologyId ?? s.topology;
    if (topo && typeof topo !== 'object') scope.topologyIds.add(String(topo));
  }
  return kept;
}

export function describeScope(scope) {
  return scope ? `site ${scope.siteName}` : 'whole Gateway';
}
