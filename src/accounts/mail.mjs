// Plain-text service e-mail (sign-in codes, invitations) through the configured provider (Resend or Brevo).
export const mailConfigured = (config) => !!(config.emailProvider && config.emailApiKey && config.emailFrom);

export async function sendMail(config, {to, subject, text}) {
  const post = async (url, headers, body) => {
    const r = await fetch(url, {method: 'POST', headers: {'content-type': 'application/json', accept: 'application/json', ...headers}, body: JSON.stringify(body), signal: AbortSignal.timeout(20000)});
    const t = await r.text();
    let j = {}; try { j = JSON.parse(t); } catch { /* not JSON */ }
    if (!r.ok) throw new Error(`${config.emailProvider} ${r.status}: ${j.message || j.error || t.slice(0, 200)}`);
    return j;
  };
  if (config.emailProvider === 'resend') {
    return (await post(`${config.emailApiUrl || 'https://api.resend.com'}/emails`, {authorization: `Bearer ${config.emailApiKey}`}, {from: config.emailFrom, to: [to], subject, text})).id || '';
  }
  const m = /^(.*)<([^>]+)>\s*$/.exec(config.emailFrom);
  return (await post(`${config.emailApiUrl || 'https://api.brevo.com'}/v3/smtp/email`, {'api-key': config.emailApiKey},
    {sender: m ? {name: m[1].trim().replace(/^"|"$/g, ''), email: m[2].trim()} : {email: config.emailFrom}, to: [{email: to}], subject, textContent: text})).messageId || '';
}
