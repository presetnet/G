function solAmount(value) {
  return value != null && /^\d+(?:\.\d+)?$/.test(String(value)) ? String(value) : null;
}

export default async function profileSales(req, res) {
  const name = String(req.query?.profile || "").trim().replace(/^@/, "");
  if (req.method !== "GET") return res.status(405).json({error:"Use GET."});
  if (!name || name.length > 100 || /[/\\?#\x00-\x1f]/.test(name) || /^\.+$/.test(name)) {
    return res.status(400).json({error:"Enter a TRIX username or wallet."});
  }
  try {
    const response = await fetch(`https://www.trix.market/api/profile/${encodeURIComponent(name)}`, {
      signal:AbortSignal.timeout(8000),
    });
    if (response.status === 404) return res.status(404).json({error:"Profile not found."});
    if (!response.ok) throw Error();
    const profile = await response.json();
    if (!profile.username) throw Error();
    const sales = profile.cardSales;
    res.setHeader("Cache-Control","public, s-maxage=60");
    return res.json({username:profile.username, wallet:profile.walletAddress || null,
      cards:Number.isSafeInteger(sales?.cards) && sales.cards >= 0 ? sales.cards : null,
      totalSol:solAmount(sales?.totalSol),
      artworkSol:solAmount(profile.artworkRevenue?.totalSol),
      checkedAt:new Date().toISOString()});
  } catch {
    return res.status(502).json({error:"TRIX profile unavailable. Try again."});
  }
}
