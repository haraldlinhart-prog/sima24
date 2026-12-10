import { Resend } from 'resend'

const resend = new Resend(process.env.RESEND_API_KEY)

// Catches bot-generated random tokens like "WXQnZcxqFFurVSKaEGSBzeH" that are short
// enough to slide past a simple length check but look nothing like a real word/name:
// very few vowels AND unnaturally frequent upper/lowercase switching. Both conditions
// are required together (not just one) specifically to avoid flagging real oddly-cased
// words — "McDonald" or "PayPal" fail the case-switch check alone but have a normal
// vowel ratio, so they correctly pass.
function isGibberish(str) {
  const trimmed = (str || '').trim();

  // Eine komplette Nachricht, die aus einem einzigen zusammenhängenden Token
  // mit gemischter Groß-/Kleinschreibung besteht (keine Leerzeichen, keine
  // Satzzeichen), ist praktisch nie eine echte menschliche Nachricht — auch
  // wenn der Vokalanteil zufällig hoch genug ist, um die Ratio-Prüfung unten
  // zu unterlaufen (z.B. durch zufällig viele "y"s).
  if (/^[a-zA-ZäöüÄÖÜß]{10,40}$/.test(trimmed) && /[a-zäöüß]/.test(trimmed) && /[A-ZÄÖÜ]/.test(trimmed)) {
    return true;
  }

  const words = (str || '').split(/\s+/).filter(w => w.length >= 6);
  const vowelChars = 'aeiouyAEIOUYäöüÄÖÜàáâãåèéêëìíîïòóôõùúûýÀÁÂÃÅÈÉÊËÌÍÎÏÒÓÔÕÙÚÛÝ';
  for (const word of words) {
    const letters = word.replace(/[^a-zA-ZäöüÄÖÜßàáâãåèéêëìíîïòóôõùúûýÀÁÂÃÅÈÉÊËÌÍÎÏÒÓÔÕÙÚÛÝ]/g, '');
    if (letters.length < 6) continue;
    let vowels = 0;
    for (const ch of letters) if (vowelChars.includes(ch)) vowels++;
    const vowelRatio = vowels / letters.length;
    let transitions = 0;
    for (let i = 1; i < letters.length; i++) {
      const prevUpper = letters[i - 1] === letters[i - 1].toUpperCase() && letters[i - 1] !== letters[i - 1].toLowerCase();
      const curUpper = letters[i] === letters[i].toUpperCase() && letters[i] !== letters[i].toLowerCase();
      if (prevUpper !== curUpper) transitions++;
    }
    const transitionRatio = transitions / (letters.length - 1);
    const vowelThreshold = letters.length >= 14 ? 0.28 : (letters.length >= 11 ? 0.22 : 0.16);
    // Normal case-transition requirement catches wildly mixed-case tokens
    // ("WXQnZcxqFFurVSKaEGSBzeH"). But bots that just capitalize the first
    // letter ("Wzmzgrzr") produce only a single transition and slide past
    // that check even at 0% vowels. Real words essentially never have a
    // near-zero vowel ratio, so treat that alone as sufficient regardless
    // of transitions.
    if (vowelRatio < vowelThreshold && (transitionRatio > 0.3 || vowelRatio < 0.10)) return true;
  }
  if (/\S{61,}/.test(str || '')) return true;
  return false;
}

// Normalizes Gmail addresses so dot/plus obfuscation (e.g. "o.o.ch.oacr4.6@gmail.com")
// can't be used to slip a blocked sender past a simple string match.
function normalizeEmail(email) {
  if (!email) return ''
  const lower = email.trim().toLowerCase()
  const [local, domain] = lower.split('@')
  if (!domain) return lower
  if (domain === 'gmail.com' || domain === 'googlemail.com') {
    const stripped = local.split('+')[0].replace(/\./g, '')
    return `${stripped}@gmail.com`
  }
  return lower
}

// Zusätzliche, engere Prüfung speziell für Nachrichten, die nur aus einem
// generierten Fantasienamen + Rechtsform bestehen (z.B. "Nmbhsyh LLC") --
// ein bei sima24.net wiederkehrendes Bot-Muster fuer "Virtual Office"-
// Anfragen. Die allgemeine isGibberish()-Pruefung zaehlt 'y' grosszuegig
// als Vokal, was ein Bot durch gezieltes Einstreuen eines 'y' ausnutzen
// kann, um knapp ueber die Schwelle zu rutschen (beobachtet 22.08.26:
// "Nmbhsyh" landet bei 0.143 statt 0.16 Schwelle -- durch das 'y' gerade
// noch drueber). Fuer dieses enge Muster (kurzes Wort + Rechtsformkuerzel,
// sonst nichts) zaehlen nur echte Vokale (a,e,i,o,u), kein 'y'.
function looksLikeFakeCompanyName(str) {
  const trimmed = (str || '').trim();
  const m = trimmed.match(/^([A-Za-zÄÖÜäöüß]{5,20})\s+(LLC|Ltd\.?|GmbH|Inc\.?|Corp\.?|Co\.?|S\.?A\.?|LLP)\.?$/i);
  if (!m) return false;
  const word = m[1];
  const realVowels = (word.match(/[aeiouAEIOUäöüÄÖÜ]/g) || []).length;
  const ratio = realVowels / word.length;
  return ratio < 0.15;
}

// Strukturelle Bot-Signale statt immer neuer Vokal-Schwellen (die Bots wiederholt
// knapp unterlaufen haben; zuletzt 28.09.26: "Gljx Yokjdoejn" / "Vlhko LLC" /
// "x.u.kulat.o.t.i.0.8.5@gmail.com", 12s Verweildauer).

// Gmail ignoriert Punkte im Local-Part. Bots zerhacken ihre Adresse deshalb in
// viele Punkt-Segmente (x.u.kulat.o.t.i.0.8.5, o.o.ch.oacr4.6), damit jede
// Einsendung wie eine neue Adresse aussieht. Echte Nutzer haben 0-2 Punkte
// (vorname.nachname) und nie mehrere Ein-Zeichen-Segmente.
function isObfuscatedGmail(email) {
  const [local, domain] = (email || '').trim().toLowerCase().split('@')
  if (domain !== 'gmail.com' && domain !== 'googlemail.com') return false
  const segments = local.split('+')[0].split('.')
  const dots = segments.length - 1
  const singleChar = segments.filter(s => s.length === 1).length
  return dots >= 3 || singleChar >= 2
}

// Ein Namensbestandteil ab 4 Buchstaben ganz ohne Vokal ("Gljx") ist kein echter
// Name; isGibberish() prueft erst ab 6 Buchstaben und sieht so etwas nicht.
function hasVowellessNamePart(name) {
  return (name || '').split(/[\s\-]+/).some(p => {
    const letters = p.replace(/[^A-Za-zÄÖÜäöüß]/g, '')
    return letters.length >= 4 && !/[aeiouyäöüAEIOUYÄÖÜ]/.test(letters)
  })
}

// Nachricht besteht nur aus "<Einzelwort> <Rechtsform>" (z.B. "Vlhko LLC"),
// ohne jede Frage oder Angabe -- das wiederkehrende Bot-Muster bei sima24.net.
function isBareCompanyMessage(str) {
  return /^[A-Za-zÄÖÜäöüß]{3,20}\s+(LLC|Ltd\.?|GmbH|Inc\.?|Corp\.?|Co\.?|S\.?A\.?|LLP)\.?$/i.test((str || '').trim())
}

const FREEMAIL = /@(gmail|googlemail|outlook|hotmail|yahoo|live|gmx|web|aol|icloud|proton(mail)?)\.[a-z.]+$/i

// Network-wide known bot senders (normalized form). Add new repeat offenders here.
const BLOCKED_EMAILS = new Set([
  'zazacukeq266@gmail.com',
  'edipajulodev85@gmail.com',
  'atanaxawum896@gmail.com',
  'oochoacr46@gmail.com',
  'narawegizu50@gmail.com',
  'uvahowov122@gmail.com',
  'rekopiridal17@gmail.com', // reported 2026-09-21, "Tejonlbd Emgehab" / "Akxasvcux LLC"
  'xukulatoti085@gmail.com', // reported 2026-09-28, "Gljx Yokjdoejn" / "Vlhko LLC"
])

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' })

  const { name, email, thema, nachricht, elapsed, website } = req.body

  if (website) return res.status(200).json({ ok: true })
  // Raised from 3s after a bot submitted at 6s (observed 2026-09-21, "Tejonlbd Emgehab" /
  // "Akxasvcux LLC") and slipped past the content checks too, since its vowel ratio was
  // high enough to dodge isGibberish/looksLikeFakeCompanyName. A real visitor filling
  // name, email, topic and a message never does it in under 8s.
  if (!elapsed || elapsed < 8) return res.status(200).json({ ok: true })
  if (!name || !email || !nachricht) return res.status(400).json({ error: 'Missing fields' })

  if (BLOCKED_EMAILS.has(normalizeEmail(email))) {
    // Silent success, no hint to the bot that this specific address is blocked.
    return res.status(200).json({ ok: true })
  }

  if (
    isObfuscatedGmail(email) ||
    hasVowellessNamePart(name) ||
    (isBareCompanyMessage(nachricht) && FREEMAIL.test(email.trim()))
  ) {
    return res.status(200).json({ ok: true })
  }

  if (isGibberish(name) || isGibberish(thema) || isGibberish(nachricht) || looksLikeFakeCompanyName(nachricht) || isAdSpam(name, [name, thema, nachricht].join(' '))) {
    // Silent success, same as honeypot/timing rejection — no hint to the bot that it
    // was specifically the content that got it caught.
    return res.status(200).json({ ok: true })
  }
  if (name.length > 80) return res.status(400).json({ error: 'Spam detected' })
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Invalid email' })

  try {
    await resend.emails.send({
      from: process.env.CONTACT_FROM || 'noreply@pan21.com',
      to: 'sima24@pan21.com',
      replyTo: email,
      subject: 'SIMA24 Enquiry – ' + (thema || 'General') + ' from ' + name,
      html: `
        <h2>New Enquiry – SIMA24 Virtual Office Pattaya</h2>
        <table style="border-collapse:collapse;width:100%">
          <tr><td style="padding:8px;font-weight:bold;width:120px">Name:</td><td style="padding:8px">${name}</td></tr>
          <tr><td style="padding:8px;font-weight:bold">Email:</td><td style="padding:8px"><a href="mailto:${email}">${email}</a></td></tr>
          <tr><td style="padding:8px;font-weight:bold">Enquiry:</td><td style="padding:8px">${thema || '–'}</td></tr>
          <tr><td style="padding:8px;font-weight:bold;vertical-align:top">Message:</td><td style="padding:8px">${nachricht.replace(/\n/g, '<br>')}</td></tr>
        </table>
        <p style="color:#999;font-size:12px;margin-top:24px">Sent via sima24.net | Form dwell time: ${elapsed}s</p>
      `,
    })
    return res.status(200).json({ ok: true })
  } catch (err) {
    console.error('Resend error:', err)
    return res.status(500).json({ error: 'Mail send failed' })
  }
}

// Werbe-Spam über Kontaktformulare (z. B. "Tan-Through-Bikinis", Dez. 2026):
// Name ohne einen einzigen Buchstaben (z. B. "999999999") oder ein Link im Text.
// Funktionsdeklaration am Dateiende ist gehoistet und überall nutzbar.
function isAdSpam(name, text) {
  const n = String(name || '').trim();
  if (n && !/\p{L}/u.test(n)) return true;
  const t = String(text || '').toLowerCase();
  if (/https?:\/\/|www\.|\b[a-z0-9-]+\.(store|shop|online|site|xyz|top|click|link)\b/.test(t)) return true;
  return ['tanthroughswim.store', 'keemail.me'].some(d => t.includes(d));
}
