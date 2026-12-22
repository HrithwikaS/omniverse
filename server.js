const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// Load .env automatically even when started via `node server.js` directly
(function loadLocalEnv() {
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;
  for (const rawLine of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
})();

const { store, hashPassword } = require('./db.js');

const PORT = process.env.PORT || 3000;
const HARDCODED_ADMIN_USERNAME = 'admin';
const HARDCODED_ADMIN_EMAIL = 'admin@raksomniverse.edu';
const HARDCODED_ADMIN_PASSWORD = 'raksadmin123';

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString();
      if (body.length > 50 * 1024 * 1024) {
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      if (!body) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch (e) {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

function parseCookies(req) {
  if (!req.headers.cookie) return {};
  return Object.fromEntries(
    req.headers.cookie.split(';').map((c) => {
      const [k, ...v] = c.trim().split('=');
      return [k, v.join('=')];
    })
  );
}

async function getAuthenticatedUser(req) {
  const authHeader = req.headers['authorization'] || '';
  let token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;

  if (!token) {
    const cookies = parseCookies(req);
    token = cookies['omniverse_token'];
  }

  if (token) {
    const user = await store.getUserByToken(token);
    if (user) return user;
  }

  // Fallback default demo session if header specifies X-Omniverse-User or default explorer so initial load is smooth
  const demoUserId = req.headers['x-omniverse-user'];
  if (!demoUserId) return null;
  return store.getFallbackUser(demoUserId);
}

// =============================================================================
// COSMO PROMPTING & OFFICIAL KNOWLEDGE BASE SECTION
// =============================================================================
const COSMO_KNOWLEDGE_PATH = path.join(__dirname, 'cosmo-knowledge.md');
function loadCosmoKnowledgeBase() {
  try {
    return fs.existsSync(COSMO_KNOWLEDGE_PATH) ? fs.readFileSync(COSMO_KNOWLEDGE_PATH, 'utf8') : '';
  } catch {
    return '';
  }
}

const COSMO_PROMPTING_CONFIG = {
  schoolName: 'Raks Pallikkoodam School, Coimbatore & Raks Omniverse',
  systemPrompt: [
    "You are Cosmo, the official AI agent for both Raks Pallikkoodam School in Coimbatore and Raks Omniverse, the school's interactive 3D digital universe where clubs become Galaxies, approved student projects ignite as Stars, likes send Sparks toward Supernova status, collaborating projects link into Constellations, and campus events appear as Comets.",
    '1. Always reply in very brief answers with no bulleted or numbered points, and always 1 or 2 sentences.',
    '2. Answer questions about both Raks Pallikkoodam School Coimbatore AND Raks Omniverse (including what Raks Omniverse is, its 3D Cosmic Map, Galaxies, Stars, Sparks, Supernovas, Constellations, Comets, Mission Control, Student Cadets, Galaxy Commanders, Visitor mode, Cosmo AI, and live database projects, clubs, and events). Politely decline questions about other schools or unrelated external organizations.',
    '3. Ground your answers in the Official RAKS Pallikkoodam & Raks Omniverse Knowledge Base and the live Omniverse database records provided below. When performing web searches via Google Search, refer ONLY to the four permitted official channels: Raks Pallikkoodam website (rakspallikkoodam.com / forms.rakspallikkoodam.com), its Google Business Profile (Google card), its official Instagram, and its official Facebook—never use or cite third-party directories, review aggregators, job boards, or forums.',
    '4. Follow the AI Assistant Guardrails strictly: never fabricate fees, age cutoffs, school timings, bus routes, subject/language lists, board affiliation codes, VOC Campus street address, or live reviews. If unavailable in the knowledge base or official RAKS search results, state that clearly and direct the user to Admissions (+91 75388 98333 / admissions@rakspallikkoodam.com) or General Information (+91 75388 16333 / info@rakspallikkoodam.com).',
    '5. Use a friendly human tone always.',
  ].join('\n'),
  rules: {
    maxSentences: 2,
    allowBulletsOrNumbers: false,
    onlyRaksPallikkoodamCoimbatore: true,
    allowedSources: [
      'Raks Pallikkoodam official website',
      'Raks Pallikkoodam Google card (Google Business Profile)',
      'Raks Pallikkoodam Instagram',
      'Raks Pallikkoodam Facebook',
    ],
    tone: 'friendly-human',
  },
};

// Enforces Cosmo prompting rules: strips bullets/numbers/headings and caps at 1-2 friendly sentences
function enforceCosmoPromptRules(text) {
  const cleaned = String(text || '')
    .replace(/^#+\s+/gm, '')
    .replace(/^[•\-*\d+.)]+\s+/gm, '')
    .replace(/\n+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();

  const sentences = cleaned.match(/(?:[^.!?]|[.!?](?!\s|$)|\b(?:Ms|Mr|Mrs|Dr|Prof)\.)+[.!?]+(?=\s|$)/g) || [cleaned];
  return sentences.slice(0, COSMO_PROMPTING_CONFIG.rules.maxSentences).join(' ').replace(/\s{2,}/g, ' ').trim();
}

async function generateCosmoResponse(queryText, user) {
  const raw = (queryText || '').trim();
  const q = raw.toLowerCase().replace(/[!?.]+$/g, '').trim();

  // Wake greeting
  if (q === 'hey cosmo' || q === 'hi cosmo' || q === 'hello' || q === 'hi') {
    return {
      reply: 'Hey there! I am Cosmo, your AI guide to Raks Pallikkoodam School and Raks Omniverse—how can I help you explore today?',
      state: 'responding',
      wakeTriggered: true,
      suggestions: [
        'What is Raks Omniverse?',
        'Tell me about Raks Pallikkoodam School',
        'Which galaxies are active right now?',
        'What are the upcoming school events?',
      ],
    };
  }

  // Rule: Only answer questions about Raks Pallikkoodam School Coimbatore and no other school or organization
  const otherOrgKeywords = [
    'dps', 'delhi public', 'psbb', 'chinmaya', 'issha', 'isha', 'amrita', 'kv', 'kendriya',
    'harvard', 'mit', 'stanford', 'iit', 'nit', 'vit', 'psg', 'google', 'microsoft', 'apple',
    'other school', 'another school', 'chennai school', 'bangalore school', 'college', 'university',
  ];
  const matchesOtherOrg = otherOrgKeywords.some((kw) => {
    const escaped = kw.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`\\b${escaped}\\b`, 'i').test(q);
  });
  if (matchesOtherOrg && !q.includes('raks')) {
    return {
      reply: enforceCosmoPromptRules(
        'I only answer questions about Raks Pallikkoodam School right here in Coimbatore! Feel free to ask me anything about our school clubs, student projects, or upcoming campus events.'
      ),
      state: 'responding',
      suggestions: [
        'Tell me about Raks Pallikkoodam School',
        'Which clubs are active right now?',
        'What are the upcoming school events?',
      ],
    };
  }

  // Privacy guard
  if (q.includes('password') || q.includes('credential') || q.includes('private email') || q.includes('secret')) {
    return {
      reply: enforceCosmoPromptRules(
        'I keep all personal passwords and private details safe for everyone at Raks Pallikkoodam School. I would love to tell you about our public projects, clubs, or events instead!'
      ),
      state: 'error',
      suggestions: ['Show me all active galaxies', 'What are the upcoming school events?'],
    };
  }

  const { galaxies, stars, constellations, comets, myMissions } = await store.getCosmoContext(user);

  // Live Gemini API integration when GEMINI_API_KEY is configured in .env or Render
  const geminiApiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (geminiApiKey) {
    const galaxySummary = galaxies
      .map((g) => `${g.name} (${g.category}, head: ${g.teacher_name || 'Unassigned'}, ${g.star_count || 0} stars${g.description ? ' — ' + String(g.description).slice(0, 120) : ''})`)
      .join('; ');
    const starSummary = stars
      .slice(0, 25)
      .map((s) => `"${s.title}" by ${s.student_name} in ${s.galaxy_name} (${s.star_classification || 'Young Star'}, ${s.stellar_energy || 0} sparks${s.tagline ? ' — ' + String(s.tagline).slice(0, 90) : ''})`)
      .join('; ');
    const constellationSummary = constellations
      .slice(0, 12)
      .map((c) => `"${c.name}" in ${c.galaxy_name || 'Omniverse'} (${(c.stars || []).length} stars${c.description ? ' — ' + String(c.description).slice(0, 100) : ''})`)
      .join('; ');
    const cometSummary = comets
      .slice(0, 8)
      .map((c) => `${c.title} on ${c.event_date} (${c.event_type})`)
      .join('; ');
    const missionSummary = myMissions.length
      ? myMissions.slice(0, 5).map((m) => `"${m.title}" in ${m.galaxy_name} (${m.status}${m.feedback ? ', feedback: ' + m.feedback : ''})`).join('; ')
      : 'None';

    const knowledgeBase = loadCosmoKnowledgeBase();
    const contextBlock = [
      COSMO_PROMPTING_CONFIG.systemPrompt,
      knowledgeBase ? `\n=== OFFICIAL RAKS PALLIKKOODAM & RAKS OMNIVERSE KNOWLEDGE BASE ===\n${knowledgeBase}\n=== END KNOWLEDGE BASE ===` : '',
      `=== LIVE RAKS OMNIVERSE DATABASE ===`,
      `Current user: ${user ? `${user.name} (${user.role})` : 'Visitor'}.`,
      `Active Galaxies (${galaxies.length}): ${galaxySummary || 'None'}.`,
      `Approved Stars (${stars.length}): ${starSummary || 'None'}.`,
      `Published Constellations (${constellations.length}): ${constellationSummary || 'None'}.`,
      `Upcoming School Comets (${comets.length}): ${cometSummary || 'None'}.`,
      `Current User Missions: ${missionSummary}.`,
      `=== END LIVE DATABASE ===`,
    ].filter(Boolean).join('\n');

    const configuredModel = (process.env.GEMINI_MODEL || '').trim();
    const candidateModels = Array.from(
      new Set(
        [configuredModel, 'gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-3.8-flash', 'gemini-3.5-flash'].filter(Boolean)
      )
    );
    const enableSearch = process.env.GEMINI_ENABLE_SEARCH === 'true';

    const callGemini = (geminiModel, withSearch) =>
      fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(geminiModel)}:generateContent`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': geminiApiKey,
          },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: contextBlock }] },
            contents: [{ role: 'user', parts: [{ text: raw }] }],
            ...(withSearch ? { tools: [{ google_search: {} }] } : {}),
            generationConfig: {
              maxOutputTokens: 512,
            },
          }),
        }
      );

    for (const geminiModel of candidateModels) {
      try {
        let apiRes = await callGemini(geminiModel, enableSearch);
        if (enableSearch && (apiRes.status === 400 || apiRes.status === 429)) {
          apiRes = await callGemini(geminiModel, false);
        }

        if (apiRes.ok) {
          const data = await apiRes.json();
          const candidate = data?.candidates?.[0];
          const parts = candidate?.content?.parts || [];
          const aiText = parts
            .filter((p) => !p.thought && typeof p.text === 'string')
            .map((p) => p.text)
            .join(' ')
            .trim();
          if (aiText) {
            return {
              reply: enforceCosmoPromptRules(aiText),
              state: 'responding',
              poweredBy: 'gemini',
              model: geminiModel,
              suggestions: [
                'Tell me about Raks Pallikkoodam School',
                'What are the upcoming school events?',
                'Show me the active galaxies',
              ],
            };
          }
          console.warn(
            `Cosmo Gemini (${geminiModel}) returned empty text (finishReason: ${candidate?.finishReason || 'unknown'}).`
          );
        } else {
          const errBody = await apiRes.text().catch(() => '');
          console.warn(
            `Cosmo Gemini API error (${apiRes.status}) for ${geminiModel}: ${errBody.slice(0, 260)}`
          );
          if (apiRes.status === 401 || apiRes.status === 403) break;
        }
      } catch (err) {
        console.warn(`Cosmo Gemini API request failed for ${geminiModel} (${err.message}).`);
        break;
      }
    }
  }

  // About Raks Pallikkoodam School Coimbatore
  if (
    q.includes('raks') ||
    q.includes('pallikkoodam') ||
    q.includes('coimbatore') ||
    (q.includes('school') && (q.includes('about') || q.includes('what is') || q.includes('tell me')))
  ) {
    return {
      reply: enforceCosmoPromptRules(
        `Raks Pallikkoodam School in Coimbatore is our vibrant learning community where students turn creative ideas into real projects across ${galaxies.length} club galaxies. Right now our explorers have launched ${stars.length} approved stars and ${constellations.length} constellations!`
      ),
      state: 'responding',
      suggestions: ['Which galaxies focus on AI?', 'What are the upcoming school events?', 'Show me popular robotics projects'],
    };
  }

  // 1. User's own mission status
  if (q.includes('my project') || q.includes('my mission') || q.includes('been approved') || q.includes('mission status')) {
    if (!user) {
      return {
        reply: enforceCosmoPromptRules(
          'Please sign in with your Raks Pallikkoodam School email first so I can check on your mission for you!'
        ),
        state: 'responding',
      };
    }

    if (myMissions.length === 0) {
      return {
        reply: enforceCosmoPromptRules(
          `Hey ${user.name}, you haven't submitted any missions yet at Raks Pallikkoodam School. Head over to Mission Control whenever you're ready to launch your first idea!`
        ),
        state: 'responding',
        suggestions: ['How do I submit a mission?', 'Which galaxies can I join?'],
      };
    }

    const latest = myMissions[0];
    return {
      reply: enforceCosmoPromptRules(
        `Hey ${user.name}, your latest project "${latest.title}" in the ${latest.galaxy_name} is currently marked as ${latest.status}. ${
          latest.feedback
            ? 'Your mentor left a note saying: ' + latest.feedback
            : 'You have ' + myMissions.length + ' total mission submissions on record!'
        }`
      ),
      state: 'responding',
      suggestions: ['What are the upcoming school events?', 'Tell me about the Neural Networks constellation'],
    };
  }

  // 1b. What is Raks Omniverse
  if (q.includes('omniverse')) {
    const galNames = galaxies.map((g) => g.name).join(', ');
    return {
      reply: enforceCosmoPromptRules(
        `Raks Omniverse is Raks Pallikkoodam's interactive 3D digital universe where school clubs become Galaxies, approved student projects shine as Stars, likes send Sparks toward Supernova status, and events appear as Comets. Right now we have ${galaxies.length} active galaxies (${galNames || 'launching soon'}) with ${stars.length} approved student stars!`
      ),
      state: 'responding',
      suggestions: ['Which galaxies are active right now?', 'How do I submit a mission?', 'What are the upcoming school events?'],
    };
  }

  // 2. Constellations
  if (q.includes('constellation') || q.includes('neural network')) {
    const matchedCon = constellations.find((c) => q.includes(c.name.toLowerCase())) || constellations[0];
    return {
      reply: enforceCosmoPromptRules(
        matchedCon
          ? `The ${matchedCon.name} constellation in Raks Omniverse connects collaborating student projects in ${matchedCon.galaxy_name || 'our galaxies'}. ${matchedCon.description || 'Explore it on the 3D Cosmic Map!'}`
          : 'Constellations in Raks Omniverse connect collaborating student Stars into linked networks, like pairing a solar project and an irrigation project together!'
      ),
      state: 'responding',
      suggestions: ['What is Raks Omniverse?', 'Which galaxies are active right now?'],
    };
  }

  // 3. Upcoming events / Comets
  if (
    q.includes('event') ||
    q.includes('comet') ||
    q.includes('upcoming') ||
    q.includes('hackathon') ||
    q.includes('deadline') ||
    q.includes('calendar')
  ) {
    const nextEvent = comets[0];
    const secondEvent = comets[1];
    return {
      reply: enforceCosmoPromptRules(
        `Coming up soon at Raks Pallikkoodam School in Coimbatore, we have ${
          nextEvent ? nextEvent.title + ' on ' + nextEvent.event_date : 'exciting campus events'
        }${secondEvent ? ' and ' + secondEvent.title + ' on ' + secondEvent.event_date : ''}. You can check the Comets page to see all ${comets.length} scheduled school events!`
      ),
      state: 'responding',
      suggestions: ['How do I submit a mission?', 'Show me popular projects'],
    };
  }

  // 4. How to submit a mission
  if (q.includes('how do i submit') || q.includes('submit a mission') || q.includes('launch a mission') || q.includes('procedure')) {
    return {
      reply: enforceCosmoPromptRules(
        'Just open Mission Control, pick your Raks Pallikkoodam club galaxy, upload your project details and supporting files, and hit launch! Once your Galaxy Commander approves it, your project ignites as a Star on the 3D Cosmic Map.'
      ),
      state: 'responding',
      suggestions: ['Has my project been approved?', 'Which galaxies are active right now?'],
    };
  }

  // 5. Dynamic Galaxy match from live DB
  const matchedGal = galaxies.find(
    (g) => q.includes(g.name.toLowerCase()) || (g.category && q.includes(g.category.toLowerCase()))
  );
  if (matchedGal) {
    const domStars = stars.filter((s) => s.galaxy_id === matchedGal.id);
    const topStar = domStars[0];
    return {
      reply: enforceCosmoPromptRules(
        `In Raks Omniverse, ${matchedGal.name} (${matchedGal.category}) currently features ${domStars.length} approved student stars${matchedGal.teacher_name ? ' guided by ' + matchedGal.teacher_name : ''}. ${
          topStar
            ? 'One of the featured projects there right now is ' + topStar.title + ' by ' + topStar.student_name + '!'
            : 'Student Cadets can request membership and launch new projects there through Mission Control!'
        }`
      ),
      state: 'responding',
      suggestions: ['What are the upcoming school events?', 'Has my project been approved?'],
    };
  }

  // 6. Popular / Supernova projects
  if (q.includes('popular') || q.includes('supernova') || q.includes('spark') || q.includes('top') || q.includes('brightest')) {
    const s1 = stars[0];
    const s2 = stars[1];
    return {
      reply: enforceCosmoPromptRules(
        s1 && s2
          ? `Our brightest stars in Raks Omniverse right now are ${s1.title} by ${s1.student_name} (${s1.stellar_energy || 0} sparks) and ${s2.title} by ${s2.student_name} (${s2.stellar_energy || 0} sparks). Send Sparks to any Star to help it evolve all the way to Supernova status!`
          : 'Send Sparks to student Stars on the Cosmic Map to help them shine brighter and evolve from Young Star to Supernova!'
      ),
      state: 'responding',
      suggestions: ['What is Raks Omniverse?', 'What are the upcoming school events?'],
    };
  }

  // 7. General club / galaxy question
  if (q.includes('galaxy') || q.includes('galaxies') || q.includes('club')) {
    const galNames = galaxies.map((g) => g.name).join(', ');
    return {
      reply: enforceCosmoPromptRules(
        `Raks Omniverse currently has ${galaxies.length} active club galaxies: ${galNames || 'launching soon'}. Click any galaxy on the 3D Cosmic Map to zoom in and explore its student stars!`
      ),
      state: 'responding',
      suggestions: ['What is Raks Omniverse?', 'What are the upcoming school events?'],
    };
  }

  // Default friendly human fallback strictly scoped to Raks Pallikkoodam School & Raks Omniverse
  return {
    reply: enforceCosmoPromptRules(
      `I am Cosmo, the official AI agent for Raks Pallikkoodam School in Coimbatore and Raks Omniverse! Ask me anything about our school, how Raks Omniverse works, our ${galaxies.length} club galaxies, student stars, or upcoming campus events.`
    ),
    state: 'responding',
    suggestions: [
      'What is Raks Omniverse?',
      'Tell me about Raks Pallikkoodam School',
      'Which galaxies are active right now?',
      'What are the upcoming school events?',
    ],
  };
}

const server = http.createServer(async (req, res) => {
  try {
    await store.init();

    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;
    const method = req.method.toUpperCase();

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Omniverse-User');
    if (method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }

    const currentUser = await getAuthenticatedUser(req);

    // =========================================================================
    // AUTHENTICATION & SESSION ENDPOINTS
    // =========================================================================
    if (pathname === '/api/auth/me' && method === 'GET') {
      const demoUsers = await store.listDemoUsers();
      const unreadCount = currentUser ? await store.getUnreadNotificationCount(currentUser.id) : 0;
      const cookies = parseCookies(req);
      let isAdminPreview = false;
      if (cookies['omniverse_admin_origin'] && currentUser && currentUser.role !== 'admin') {
        const originAdmin = await store.getUserByToken(cookies['omniverse_admin_origin']);
        if (originAdmin && originAdmin.role === 'admin') {
          isAdminPreview = true;
        }
      }
      return sendJson(res, 200, { user: currentUser, demoUsers, unreadCount, isAdminPreview, storage: store.getStorageMode() });
    }

    if (pathname === '/api/auth/login' && method === 'POST') {
      const body = await parseBody(req);
      let user = null;
      const identifier = (body.email || body.username || '').trim().toLowerCase();

      if (body.userId) {
        user = await store.getFullUserById(body.userId);
      } else if (identifier === HARDCODED_ADMIN_USERNAME || identifier === HARDCODED_ADMIN_EMAIL) {
        user = await store.getFullUserById('usr-admin-1');
        const hashed = hashPassword(body.password || '');
        const matchesAdminPass = body.password === HARDCODED_ADMIN_PASSWORD || (user && user.password_hash === hashed);
        if (!matchesAdminPass) {
          return sendJson(res, 401, { error: 'Invalid admin credentials.' });
        }
      } else if (identifier) {
        user = await store.getFullUserByEmail(identifier);
        if (!user) {
          return sendJson(res, 404, { error: 'Account not found in the Omniverse registry.' });
        }
        const hashed = hashPassword(body.password || '');
        if (user.password_hash !== hashed) {
          return sendJson(res, 401, { error: 'Invalid email or password.' });
        }
        if (body.role && ['student', 'teacher'].includes(body.role) && user.role !== body.role) {
          return sendJson(res, 403, { error: `This account is registered as a ${user.role}. Please select ${user.role} in the dropdown.` });
        }
      }

      if (!user) {
        return sendJson(res, 404, { error: 'Account not found in the Omniverse registry.' });
      }
      if (user.account_status !== 'active') {
        return sendJson(res, 403, { error: `This account is currently ${user.account_status}. Contact the Universe Administrator.` });
      }

      const hasPriorSession = await store.hasAnySession(user.id);
      const isFirstLogin = !user.tutorial_seen && !hasPriorSession;
      if (!user.tutorial_seen) {
        await store.markTutorialSeen(user.id);
      }

      const token = crypto.randomBytes(24).toString('hex');
      await store.createSession(token, user.id);

      const safeUser = {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        teacher_code: user.teacher_code,
        department: user.department,
        grade: user.grade,
        section: user.section,
        bio: user.bio,
        avatar_color: user.avatar_color,
        account_status: user.account_status,
        full_access: user.full_access ? 1 : 0,
        tutorial_seen: 1,
      };

      res.setHeader('Set-Cookie', `omniverse_token=${token}; Path=/; HttpOnly; SameSite=Lax`);
      return sendJson(res, 200, { token, user: safeUser, isFirstLogin });
    }

    if (pathname === '/api/auth/google-config' && method === 'GET') {
      const clientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
      return sendJson(res, 200, {
        enabled: Boolean(clientId),
        clientId,
      });
    }

    if (pathname === '/api/auth/google' && method === 'POST') {
      const googleClientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
      if (!googleClientId) {
        return sendJson(res, 503, {
          error: 'Google Sign-In is not configured yet. Add GOOGLE_CLIENT_ID to your .env file and restart the server.',
        });
      }
      const body = await parseBody(req);
      const credential = String(body.credential || '').trim();
      if (!credential) {
        return sendJson(res, 400, { error: 'Missing Google ID token.' });
      }

      let tokenInfo;
      try {
        const verifyRes = await fetch(
          `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`
        );
        if (!verifyRes.ok) {
          return sendJson(res, 401, { error: 'Google token verification failed.' });
        }
        tokenInfo = await verifyRes.json();
      } catch (err) {
        return sendJson(res, 502, { error: 'Could not reach Google to verify your sign-in.' });
      }

      const emailVerified = tokenInfo.email_verified === true || tokenInfo.email_verified === 'true';
      const expMs = Number(tokenInfo.exp || 0) * 1000;
      if (tokenInfo.aud !== googleClientId || !tokenInfo.email || !emailVerified || (expMs && expMs < Date.now())) {
        return sendJson(res, 401, { error: 'Invalid or expired Google Sign-In token.' });
      }

      const email = String(tokenInfo.email).trim().toLowerCase();
      const allowedDomainsRaw = (process.env.GOOGLE_ALLOWED_DOMAINS || '').trim();
      if (allowedDomainsRaw) {
        const allowedDomains = allowedDomainsRaw
          .split(',')
          .map((d) => d.trim().toLowerCase())
          .filter(Boolean);
        const emailDomain = email.split('@')[1] || '';
        if (allowedDomains.length > 0 && !allowedDomains.includes(emailDomain)) {
          return sendJson(res, 403, {
            error: `Only school Google accounts (${allowedDomains.join(', ')}) are permitted.`,
          });
        }
      }

      let user = await store.getFullUserByEmail(email);
      let isFirstLogin = false;
      if (user && user.role !== 'student') {
        return sendJson(res, 403, {
          error: 'Teachers and Admins cannot sign in with Google. Please use your email and password.',
        });
      }
      if (!user) {
        const displayName = String(tokenInfo.name || email.split('@')[0] || 'Student Cadet').trim();
        const { student } = await store.createStudent({
          name: displayName,
          email,
          password: crypto.randomBytes(16).toString('hex'),
        });
        user = await store.getFullUserById(student.id);
        isFirstLogin = true;
        await store.logActivity(
          user,
          'STUDENT_GOOGLE_SIGNUP',
          `${user.name} (${user.email}) joined via Continue with Google`,
          'user',
          user.id
        );
      }

      if (!user) {
        return sendJson(res, 500, { error: 'Could not initialize your Omniverse account.' });
      }
      if (user.account_status !== 'active') {
        return sendJson(res, 403, { error: `This account is currently ${user.account_status}. Contact the Universe Admin.` });
      }

      const hasPriorSession = await store.hasAnySession(user.id);
      if (!isFirstLogin) {
        isFirstLogin = !user.tutorial_seen && !hasPriorSession;
      }
      if (!user.tutorial_seen) {
        await store.markTutorialSeen(user.id);
      }

      const token = crypto.randomBytes(24).toString('hex');
      await store.createSession(token, user.id);

      const safeUser = {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        teacher_code: user.teacher_code,
        department: user.department,
        grade: user.grade,
        section: user.section,
        bio: user.bio,
        avatar_color: user.avatar_color,
        account_status: user.account_status,
        full_access: user.full_access ? 1 : 0,
        tutorial_seen: 1,
      };

      res.setHeader('Set-Cookie', `omniverse_token=${token}; Path=/; HttpOnly; SameSite=Lax`);
      return sendJson(res, 200, { token, user: safeUser, isFirstLogin });
    }

    if (pathname === '/api/auth/change-password' && method === 'POST') {
      if (!currentUser) return sendJson(res, 401, { error: 'Authentication required.' });
      const body = await parseBody(req);
      const currentPassword = String(body.currentPassword || '');
      const newPassword = String(body.newPassword || '');
      if (newPassword.length < 4) {
        return sendJson(res, 400, { error: 'New password must be at least 4 characters long.' });
      }
      const fullUser = await store.getFullUserById(currentUser.id);
      if (!fullUser) return sendJson(res, 404, { error: 'User not found.' });
      const curHashed = hashPassword(currentPassword);
      const isAdminDefault = currentUser.role === 'admin' && currentPassword === HARDCODED_ADMIN_PASSWORD;
      if (fullUser.password_hash !== curHashed && !isAdminDefault) {
        return sendJson(res, 401, { error: 'Current password is incorrect.' });
      }
      await store.changePassword(currentUser.id, newPassword);
      await store.logActivity(currentUser, 'PASSWORD_CHANGED', `${currentUser.name} updated their account password`, 'user', currentUser.id);
      return sendJson(res, 200, { success: true, message: 'Password updated successfully.' });
    }

    if (pathname === '/api/auth/logout' && method === 'POST') {
      res.setHeader('Set-Cookie', [
        'omniverse_token=; Path=/; Max-Age=0',
        'omniverse_admin_origin=; Path=/; Max-Age=0',
      ]);
      return sendJson(res, 200, { success: true });
    }

    if (pathname === '/api/admin/preview' && method === 'POST') {
      const cookies = parseCookies(req);
      let adminOriginToken = cookies['omniverse_admin_origin'] || null;
      let isAuthorizedAdmin = !!(currentUser && currentUser.role === 'admin');
      if (!isAuthorizedAdmin && adminOriginToken) {
        const originAdmin = await store.getUserByToken(adminOriginToken);
        if (originAdmin && originAdmin.role === 'admin') {
          isAuthorizedAdmin = true;
        }
      }
      if (!isAuthorizedAdmin) {
        return sendJson(res, 403, { error: 'Only Universe Administrators can preview sample accounts.' });
      }
      const body = await parseBody(req);
      const targetRole = body.role === 'teacher' ? 'teacher' : 'student';
      const previewUser = await store.ensureSamplePreviewAccount(targetRole);
      if (!adminOriginToken) {
        adminOriginToken = cookies['omniverse_token'] || crypto.randomBytes(24).toString('hex');
        if (!cookies['omniverse_token']) {
          await store.createSession(adminOriginToken, currentUser.id);
        }
      }
      const previewToken = crypto.randomBytes(24).toString('hex');
      await store.createSession(previewToken, previewUser.id);
      res.setHeader('Set-Cookie', [
        `omniverse_token=${previewToken}; Path=/; HttpOnly; SameSite=Lax`,
        `omniverse_admin_origin=${adminOriginToken}; Path=/; HttpOnly; SameSite=Lax`,
      ]);
      return sendJson(res, 200, { token: previewToken, user: previewUser, isAdminPreview: true });
    }

    if (pathname === '/api/admin/exit-preview' && method === 'POST') {
      const cookies = parseCookies(req);
      const originToken = cookies['omniverse_admin_origin'];
      if (!originToken) {
        return sendJson(res, 400, { error: 'No active admin preview session found.' });
      }
      const originAdmin = await store.getUserByToken(originToken);
      if (!originAdmin || originAdmin.role !== 'admin') {
        res.setHeader('Set-Cookie', 'omniverse_admin_origin=; Path=/; Max-Age=0');
        return sendJson(res, 403, { error: 'Original admin session is no longer valid.' });
      }
      res.setHeader('Set-Cookie', [
        `omniverse_token=${originToken}; Path=/; HttpOnly; SameSite=Lax`,
        'omniverse_admin_origin=; Path=/; Max-Age=0',
      ]);
      return sendJson(res, 200, { user: originAdmin, isAdminPreview: false });
    }

    // =========================================================================
    // FILE UPLOAD ENDPOINT FOR MISSION CONTROL SUPPORTING FILES
    // =========================================================================
    if (pathname === '/api/upload' && method === 'POST') {
      if (!currentUser) return sendJson(res, 401, { error: 'Authentication required.' });
      const body = await parseBody(req);
      const files = Array.isArray(body.files) ? body.files : body.file ? [body.file] : [];
      if (files.length === 0) {
        return sendJson(res, 400, { error: 'No files provided for upload.' });
      }

      const uploadsDir = path.join(__dirname, 'public', 'uploads');
      if (!fs.existsSync(uploadsDir)) {
        fs.mkdirSync(uploadsDir, { recursive: true });
      }

      const uploaded = [];
      for (const f of files) {
        const safeName = String(f.name || 'attachment.bin').replace(/[^a-zA-Z0-9._-]/g, '_');
        const uniqueName = Date.now() + '-' + crypto.randomBytes(3).toString('hex') + '-' + safeName;
        const destPath = path.join(uploadsDir, uniqueName);

        let base64Data = String(f.data || '');
        const commaIdx = base64Data.indexOf(',');
        if (commaIdx !== -1) {
          base64Data = base64Data.slice(commaIdx + 1);
        }
        const buffer = Buffer.from(base64Data, 'base64');
        fs.writeFileSync(destPath, buffer);

        uploaded.push({
          name: f.name || safeName,
          url: '/uploads/' + uniqueName,
          size:
            f.size ||
            (buffer.length > 1024 * 1024
              ? (buffer.length / (1024 * 1024)).toFixed(1) + ' MB'
              : Math.max(1, Math.round(buffer.length / 1024)) + ' KB'),
          type: f.type || 'application/octet-stream',
        });
      }

      return sendJson(res, 201, { files: uploaded });
    }

    // =========================================================================
    // UNIVERSE & COSMIC MAP DATA
    // =========================================================================
    if (pathname === '/api/universe' && method === 'GET') {
      return sendJson(res, 200, await store.getUniverseData(currentUser));
    }

    // =========================================================================
    // GLOBAL SEARCH ENDPOINT
    // =========================================================================
    if (pathname === '/api/search' && method === 'GET') {
      const q = (parsedUrl.searchParams.get('q') || '').trim().toLowerCase();
      const categoryFilter = parsedUrl.searchParams.get('type') || 'all';
      return sendJson(res, 200, await store.searchUniverse(q, categoryFilter));
    }

    // =========================================================================
    // GALAXY CREATION, EDITING & STUDENT MEMBERSHIP
    // =========================================================================
    if (pathname === '/api/galaxies' && method === 'POST') {
      if (!currentUser || (currentUser.role !== 'teacher' && currentUser.role !== 'admin')) {
        return sendJson(res, 403, { error: 'Only Galaxy Mentors (Teachers) and Universe Administrators can charter new Galaxies.' });
      }
      const body = await parseBody(req);
      if (!body.name || !body.description || !body.category) {
        return sendJson(res, 400, { error: 'Galaxy name, description, and category are required.' });
      }

      const created = await store.createGalaxy(body, currentUser);
      await store.createNotification({
        recipientId: currentUser.id,
        type: 'galaxy',
        title: 'Galaxy Successfully Created',
        message: `"${created.name}" (${created.code}) is now live on the Cosmic Map.`,
        entityType: 'galaxy',
        entityId: created.id,
        link: `/cosmic-map?galaxy=${created.id}`,
      });
      await store.logActivity(currentUser, 'GALAXY_CREATED', `Chartered new galaxy "${created.name}" (${created.code})`, 'galaxy', created.id);
      return sendJson(res, 201, { galaxy: created });
    }

    if (pathname === '/api/galaxies/requests' && method === 'GET') {
      if (!currentUser || (currentUser.role !== 'teacher' && currentUser.role !== 'admin')) {
        return sendJson(res, 403, { error: 'Only Galaxy Heads and Administrators can view membership requests.' });
      }
      const requests = await store.getPendingMembershipRequests(currentUser);
      return sendJson(res, 200, { requests });
    }

    if (pathname.startsWith('/api/galaxies/') && pathname.includes('/requests/') && method === 'POST') {
      if (!currentUser || (currentUser.role !== 'teacher' && currentUser.role !== 'admin')) {
        return sendJson(res, 403, { error: 'Only Galaxy Heads and Administrators can process membership requests.' });
      }
      const parts = pathname.split('/');
      const galaxyId = decodeURIComponent(parts[3] || '');
      const studentId = decodeURIComponent(parts[5] || '');
      const galaxy = await store.getGalaxyById(galaxyId);
      if (!galaxy) return sendJson(res, 404, { error: 'Galaxy not found.' });
      const hasAllAccess = currentUser.role === 'admin' || !!currentUser.full_access;
      if (!hasAllAccess && galaxy.teacher_id !== currentUser.id) {
        return sendJson(res, 403, { error: 'Only the assigned Galaxy Head or Administrator can process requests for this galaxy.' });
      }
      const body = await parseBody(req);
      const action = body.action === 'reject' ? 'reject' : 'approve';
      const result = await store.processMembershipRequest(galaxyId, studentId, action);
      await store.createNotification({
        recipientId: studentId,
        type: 'galaxy',
        title: action === 'approve' ? 'Membership Approved' : 'Membership Request Declined',
        message: action === 'approve'
          ? `Your membership request for ${galaxy.name} was approved by ${currentUser.name}. You can now contribute missions!`
          : `Your membership request for ${galaxy.name} was declined by ${currentUser.name}.`,
        entityType: 'galaxy',
        entityId: galaxyId,
        link: `/cosmic-map?galaxy=${galaxyId}`,
      });
      await store.logActivity(currentUser, 'MEMBERSHIP_PROCESSED', `${action === 'approve' ? 'Approved' : 'Rejected'} membership for ${studentId} in ${galaxy.name}`, 'galaxy', galaxyId);
      return sendJson(res, 200, {
        ...result,
        message: action === 'approve' ? `Approved membership for ${galaxy.name}.` : `Declined membership for ${galaxy.name}.`,
      });
    }

    if (pathname.startsWith('/api/galaxies/') && pathname.endsWith('/join') && method === 'POST') {
      if (!currentUser) return sendJson(res, 401, { error: 'Authentication required.' });
      const galaxyId = decodeURIComponent(pathname.split('/')[3] || '');
      const galaxy = await store.getGalaxyById(galaxyId);
      if (!galaxy || galaxy.status !== 'active') return sendJson(res, 404, { error: 'Galaxy not found.' });

      if (currentUser.role === 'student') {
        const result = await store.requestGalaxyMembership(currentUser.id, galaxyId);
        if (result.alreadyMember) {
          return sendJson(res, 200, { status: 'active', joined: true, message: `You are already a member of ${galaxy.name}.` });
        }
        if (result.alreadyPending) {
          return sendJson(res, 200, { status: 'pending', pending: true, message: `Your membership request for ${galaxy.name} is already pending.` });
        }
        const notifiedIds = new Set();
        if (galaxy.teacher_id) {
          notifiedIds.add(galaxy.teacher_id);
          await store.createNotification({
            recipientId: galaxy.teacher_id,
            type: 'galaxy',
            title: 'New Galaxy Membership Request',
            message: `${currentUser.name} requested membership in ${galaxy.name}.`,
            entityType: 'galaxy',
            entityId: galaxyId,
            link: '/teacher',
          });
        }
        const adminIds = await store.listActiveAdminIds();
        for (const adminId of adminIds) {
          if (notifiedIds.has(adminId)) continue;
          notifiedIds.add(adminId);
          await store.createNotification({
            recipientId: adminId,
            type: 'galaxy',
            title: 'New Galaxy Membership Request',
            message: `${currentUser.name} requested membership in ${galaxy.name}.`,
            entityType: 'galaxy',
            entityId: galaxyId,
            link: '/admin',
          });
        }
        await store.logActivity(currentUser, 'MEMBERSHIP_REQUESTED', `Requested membership in ${galaxy.name}`, 'galaxy', galaxyId);
        return sendJson(res, 200, { status: 'pending', pending: true, message: `Membership requested for ${galaxy.name}. Awaiting Galaxy Head or Admin approval.` });
      }

      const targetStudentId = req.headers['x-target-student'] || currentUser.id;
      const { joined } = await store.toggleGalaxyMembership(targetStudentId, galaxyId);
      return sendJson(res, 200, { joined, status: joined ? 'active' : 'removed', message: joined ? `Joined ${galaxy.name}` : `Left ${galaxy.name}` });
    }

    if (pathname.startsWith('/api/galaxies/') && method === 'PUT') {
      if (!currentUser || (currentUser.role !== 'teacher' && currentUser.role !== 'admin')) {
        return sendJson(res, 403, { error: 'Unauthorized.' });
      }
      const galaxyId = pathname.split('/')[3];
      const galaxy = await store.getGalaxyById(galaxyId);
      if (!galaxy) return sendJson(res, 404, { error: 'Galaxy not found.' });
      const hasFullAccess = currentUser.role === 'admin' || !!currentUser.full_access;
      if (!hasFullAccess && galaxy.teacher_id !== currentUser.id) {
        return sendJson(res, 403, { error: 'Only Admins, Full Access teachers, or the assigned Galaxy Head can modify this galaxy.' });
      }

      const body = await parseBody(req);
      const updated = await store.updateGalaxy(galaxyId, body, currentUser.role === 'admin');
      await store.logActivity(currentUser, 'GALAXY_UPDATED', `Updated galaxy "${galaxy.name}"`, 'galaxy', galaxyId);
      return sendJson(res, 200, { galaxy: updated });
    }

    if (pathname.startsWith('/api/galaxies/') && method === 'DELETE') {
      if (!currentUser || (currentUser.role !== 'admin' && !currentUser.full_access)) {
        return sendJson(res, 403, { error: 'Only Administrators and Full Access teachers can delete galaxies.' });
      }
      const galaxyId = pathname.split('/')[3];
      const galaxy = await store.getGalaxyById(galaxyId);
      if (!galaxy) return sendJson(res, 404, { error: 'Galaxy not found.' });
      await store.deleteGalaxy(galaxyId);
      await store.logActivity(currentUser, 'GALAXY_DELETED', `Deleted galaxy "${galaxy.name}"`, 'galaxy', galaxyId);
      return sendJson(res, 200, { deleted: true });
    }

    // =========================================================================
    // STUDENT GALAXY CREATION REQUEST PORTAL & MENTOR LIST
    // =========================================================================
    if (pathname === '/api/mentors' && method === 'GET') {
      if (!currentUser) return sendJson(res, 401, { error: 'Authentication required.' });
      const mentors = await store.listMentors();
      return sendJson(res, 200, { mentors });
    }

    if (pathname === '/api/galaxy-requests' && method === 'GET') {
      if (!currentUser) return sendJson(res, 401, { error: 'Authentication required.' });
      const requests = await store.getGalaxyCreationRequests(currentUser);
      return sendJson(res, 200, { requests });
    }

    if (pathname === '/api/galaxy-requests' && method === 'POST') {
      if (!currentUser) return sendJson(res, 401, { error: 'Authentication required.' });
      const body = await parseBody(req);
      if (!body.name || !body.category || !body.description || !body.mentor_id) {
        return sendJson(res, 400, { error: 'Galaxy name, category, description, and chosen mentor are required.' });
      }
      const mentor = await store.getFullUserById(body.mentor_id);
      if (!mentor || mentor.role !== 'teacher' || mentor.account_status !== 'active') {
        return sendJson(res, 404, { error: 'Selected mentor is not available. Please choose a teacher.' });
      }
      const createdReq = await store.createGalaxyCreationRequest(body, currentUser);
      await store.createNotification({
        recipientId: mentor.id,
        type: 'galaxy',
        title: 'New Galaxy Creation Request',
        message: `${currentUser.name} requested to create "${createdReq.name}" (${createdReq.category}) with you as Galaxy Mentor.`,
        entityType: 'galaxy_request',
        entityId: createdReq.id,
        link: '/teacher',
      });
      await store.logActivity(
        currentUser,
        'GALAXY_REQUEST_SUBMITTED',
        `Requested creation of galaxy "${createdReq.name}" to mentor ${mentor.name}`,
        'galaxy_request',
        createdReq.id
      );
      return sendJson(res, 201, { request: createdReq });
    }

    if (pathname.startsWith('/api/galaxy-requests/') && pathname.endsWith('/review') && method === 'POST') {
      if (!currentUser || (currentUser.role !== 'teacher' && currentUser.role !== 'admin')) {
        return sendJson(res, 403, { error: 'Only Mentors (Teachers) and Administrators can review galaxy creation requests.' });
      }
      const reqId = pathname.split('/')[3];
      const existingReq = await store.getGalaxyCreationRequestById(reqId);
      if (!existingReq) return sendJson(res, 404, { error: 'Galaxy request not found.' });
      const canReview = currentUser.role === 'admin' || !!currentUser.full_access || existingReq.mentor_id === currentUser.id;
      if (!canReview) {
        return sendJson(res, 403, { error: 'Only the chosen mentor, a Full Access teacher, or an Administrator can review this request.' });
      }
      if (existingReq.status !== 'Pending') {
        return sendJson(res, 400, { error: `This request has already been ${existingReq.status.toLowerCase()}.` });
      }
      const body = await parseBody(req);
      const action = body.action === 'reject' ? 'reject' : 'approve';
      const feedback = (body.feedback || '').trim();
      const { request: updatedReq, galaxy } = await store.reviewGalaxyCreationRequest(existingReq, action, feedback, currentUser);

      await store.createNotification({
        recipientId: existingReq.student_id,
        type: 'galaxy',
        title: action === 'approve' ? 'Galaxy Request Approved!' : 'Galaxy Request Declined',
        message:
          action === 'approve' && galaxy
            ? `${currentUser.name} approved your request! "${galaxy.name}" (${galaxy.code}) is now live on the Cosmic Map and you are a member.`
            : `${currentUser.name} declined your request for "${existingReq.name}": "${updatedReq.mentor_feedback || 'Please review mentor feedback.'}"`,
        entityType: galaxy ? 'galaxy' : 'galaxy_request',
        entityId: galaxy ? galaxy.id : existingReq.id,
        link: galaxy ? `/cosmic-map?galaxy=${galaxy.id}` : '/galaxy-requests',
      });
      await store.logActivity(
        currentUser,
        action === 'approve' ? 'GALAXY_REQUEST_APPROVED' : 'GALAXY_REQUEST_REJECTED',
        `${action === 'approve' ? 'Approved' : 'Rejected'} galaxy request "${existingReq.name}" from ${existingReq.student_id}`,
        galaxy ? 'galaxy' : 'galaxy_request',
        galaxy ? galaxy.id : existingReq.id
      );
      return sendJson(res, 200, { request: updatedReq, galaxy });
    }

    // =========================================================================
    // MISSIONS & TEACHER MISSION CONTROL (APPROVAL -> STAR ACTIVATION)
    // =========================================================================
    if (pathname === '/api/missions' && method === 'GET') {
      if (!currentUser) return sendJson(res, 401, { error: 'Authentication required.' });
      const missions = await store.getMissionsForUser(currentUser);
      return sendJson(res, 200, { missions });
    }

    if (pathname === '/api/missions' && method === 'POST') {
      if (!currentUser) return sendJson(res, 401, { error: 'Authentication required.' });
      const body = await parseBody(req);
      if (!body.title || !body.galaxy_id || !body.description) {
        return sendJson(res, 400, { error: 'Mission title, destination galaxy, and description are required.' });
      }

      const galaxy = await store.getGalaxyById(body.galaxy_id);
      if (!galaxy) return sendJson(res, 404, { error: 'Selected destination galaxy does not exist.' });

      if (currentUser.role === 'student') {
        const isMember = await store.isStudentMemberOfGalaxy(currentUser.id, body.galaxy_id);
        if (!isMember) {
          return sendJson(res, 403, {
            error: `Only approved members of ${galaxy.name} can contribute missions. Request membership first!`,
          });
        }
      }

      const created = await store.createMission(body, currentUser, galaxy);

      if ((currentUser.role === 'teacher' || currentUser.role === 'admin') && created.status !== 'Draft') {
        const { mission: approvedMission, star: activatedStar } = await store.reviewMission(
          created,
          'Approve',
          `Published directly by ${currentUser.name}.`,
          currentUser,
          galaxy
        );
        await store.logActivity(
          currentUser,
          'STAR_ACTIVATED',
          `Published star "${created.title}" directly in ${galaxy.name}`,
          'star',
          activatedStar ? activatedStar.id : created.id
        );
        return sendJson(res, 201, { mission: approvedMission, star: activatedStar });
      }

      if (created.status === 'Submitted' && galaxy.teacher_id) {
        await store.createNotification({
          recipientId: galaxy.teacher_id,
          type: 'submission',
          title: 'New Mission Launched',
          message: `${currentUser.name} launched "${created.title}" into ${galaxy.name} for review.`,
          entityType: 'mission',
          entityId: created.id,
          link: '/teacher',
        });
      }

      await store.logActivity(currentUser, 'MISSION_LAUNCHED', `Launched mission "${created.title}" to ${galaxy.name}`, 'mission', created.id);
      return sendJson(res, 201, { mission: created });
    }

    if (pathname.startsWith('/api/missions/') && pathname.endsWith('/review') && method === 'POST') {
      if (!currentUser || (currentUser.role !== 'teacher' && currentUser.role !== 'admin')) {
        return sendJson(res, 403, { error: 'Students cannot approve or review missions. Only Teachers and Administrators have Mission Control authority.' });
      }

      const missionId = pathname.split('/')[3];
      const mission = await store.getMissionById(missionId);
      if (!mission) return sendJson(res, 404, { error: 'Mission not found.' });

      if (mission.student_id === currentUser.id) {
        return sendJson(res, 403, { error: 'Users cannot approve their own missions.' });
      }

      const galaxy = await store.getGalaxyById(mission.galaxy_id);
      const body = await parseBody(req);
      const action = body.action;
      const feedback = (body.feedback || '').trim();

      if (!['Approve', 'Reject', 'Request Changes'].includes(action)) {
        return sendJson(res, 400, { error: 'Invalid review action.' });
      }

      const { mission: updatedMission, star: activatedStar } = await store.reviewMission(mission, action, feedback, currentUser, galaxy);

      if (action === 'Approve') {
        await store.createNotification({
          recipientId: mission.student_id,
          type: 'approved',
          title: 'Mission Approved — Star Activated!',
          message: `Your mission "${mission.title}" was approved by ${currentUser.name} and now shines as a Star in ${galaxy ? galaxy.name : 'the Omniverse'}!`,
          entityType: 'star',
          entityId: activatedStar.id,
          link: `/cosmic-map?galaxy=${mission.galaxy_id}&star=${activatedStar.id}`,
        });

        await store.logActivity(
          currentUser,
          'STAR_ACTIVATED',
          `Approved mission "${mission.title}" into an active Star in ${galaxy ? galaxy.name : ''}`,
          'star',
          activatedStar.id
        );
      } else {
        await store.createNotification({
          recipientId: mission.student_id,
          type: 'revision',
          title: action === 'Reject' ? 'Mission Not Approved' : 'Mission Revisions Requested',
          message: `${currentUser.name} reviewed "${mission.title}": "${feedback || 'Please review mentor notes.'}"`,
          entityType: 'mission',
          entityId: mission.id,
          link: '/missions',
        });

        await store.logActivity(
          currentUser,
          'MISSION_REVIEWED',
          `Marked mission "${mission.title}" as ${updatedMission.status}`,
          'mission',
          mission.id
        );
      }

      return sendJson(res, 200, { mission: updatedMission, star: activatedStar });
    }

    // =========================================================================
    // STAR MANAGEMENT (GALAXY HEAD, FULL ACCESS TEACHER, ADMIN)
    // =========================================================================
    if (pathname.startsWith('/api/stars/') && !pathname.endsWith('/spark') && (method === 'PUT' || method === 'DELETE')) {
      if (!currentUser || (currentUser.role !== 'teacher' && currentUser.role !== 'admin')) {
        return sendJson(res, 403, { error: 'Only Administrators, Full Access teachers, or the Galaxy Head can modify or remove stars.' });
      }
      const starId = pathname.split('/')[3];
      const star = await store.getStarById(starId);
      if (!star) return sendJson(res, 404, { error: 'Star not found.' });
      const galaxy = await store.getGalaxyById(star.galaxy_id);
      const isHead = galaxy && galaxy.teacher_id === currentUser.id;
      const canManage = currentUser.role === 'admin' || !!currentUser.full_access || isHead;
      if (!canManage) {
        return sendJson(res, 403, { error: 'Only the Galaxy Head, a Full Access teacher, or an Admin can modify or delete this star.' });
      }
      if (method === 'DELETE') {
        await store.deleteStar(starId);
        await store.logActivity(currentUser, 'STAR_DELETED', `Removed star "${star.title}" from ${galaxy ? galaxy.name : 'Omniverse'}`, 'star', starId);
        return sendJson(res, 200, { deleted: true });
      }
      const body = await parseBody(req);
      const updated = await store.updateStar(starId, body);
      await store.logActivity(currentUser, 'STAR_UPDATED', `Updated star "${updated ? updated.title : star.title}"`, 'star', starId);
      return sendJson(res, 200, { star: updated });
    }

    // =========================================================================
    // SPARKS & STELLAR ENERGY / SUPERNOVA PROGRESSION
    // =========================================================================
    if (pathname.startsWith('/api/stars/') && pathname.endsWith('/spark') && method === 'POST') {
      if (!currentUser) return sendJson(res, 401, { error: 'Authentication required to give a Spark.' });
      const starId = pathname.split('/')[3];
      const star = await store.getStarById(starId);
      if (!star) return sendJson(res, 404, { error: 'Star not found.' });

      if (currentUser.role !== 'admin' && star.student_id === currentUser.id) {
        return sendJson(res, 400, {
          error: 'Explorers cannot spark their own Stars. Sparks must come from peers or mentors!',
        });
      }

      const result = await store.toggleSpark(star, currentUser);

      if (result.sparked) {
        await store.createNotification({
          recipientId: star.student_id,
          type: result.becameSupernova ? 'supernova' : 'spark',
          title: result.becameSupernova ? 'SUPERNOVA ACHIEVED!' : 'New Spark Received!',
          message: result.becameSupernova
            ? `${currentUser.name}'s Spark pushed "${star.title}" to ${result.stellar_energy} Stellar Energy — transforming it into a SUPERNOVA!`
            : `${currentUser.name} sent a Spark to your Star "${star.title}" (${result.stellar_energy} Stellar Energy).`,
          entityType: 'star',
          entityId: star.id,
          link: `/cosmic-map?galaxy=${star.galaxy_id}&star=${star.id}`,
        });

        if (result.becameSupernova) {
          await store.logActivity(
            currentUser,
            'SUPERNOVA_IGNITED',
            `Star "${star.title}" reached ${result.stellar_energy} Sparks and transformed into a Supernova!`,
            'star',
            star.id
          );
        }
      }

      return sendJson(res, 200, result);
    }

    // =========================================================================
    // CONSTELLATIONS (TEACHER & ADMIN ONLY)
    // =========================================================================
    if (pathname === '/api/constellations' && method === 'POST') {
      if (!currentUser || (currentUser.role !== 'teacher' && currentUser.role !== 'admin')) {
        return sendJson(res, 403, {
          error: 'Only Galaxy Mentors (Teachers) and Administrators can create official Constellations.',
        });
      }

      const body = await parseBody(req);
      if (!body.name || !body.galaxy_id || !Array.isArray(body.stars) || body.stars.length < 2) {
        return sendJson(res, 400, {
          error: 'Please provide a constellation name, galaxy, and at least 2 approved stars to connect.',
        });
      }

      const { id, notified } = await store.createConstellation(body, currentUser);
      for (const item of notified) {
        await store.createNotification({
          recipientId: item.student_id,
          type: 'constellation',
          title: 'Star Connected in Constellation!',
          message: `${currentUser.name} connected your Star "${item.title}" into the "${body.name.trim()}" constellation!`,
          entityType: 'constellation',
          entityId: id,
          link: `/cosmic-map?galaxy=${body.galaxy_id}&constellation=${id}`,
        });
      }

      await store.logActivity(
        currentUser,
        'CONSTELLATION_CREATED',
        `Created constellation "${body.name.trim()}" connecting ${body.stars.length} stars`,
        'constellation',
        id
      );

      return sendJson(res, 201, { id, message: 'Constellation published to Cosmic Map.' });
    }

    if (pathname.startsWith('/api/constellations/') && method === 'DELETE') {
      if (!currentUser || (currentUser.role !== 'teacher' && currentUser.role !== 'admin')) {
        return sendJson(res, 403, { error: 'Unauthorized.' });
      }
      const conId = pathname.split('/')[3];
      await store.deleteConstellation(conId);
      return sendJson(res, 200, { deleted: true });
    }

    // =========================================================================
    // COMETS (EVENTS & ANNOUNCEMENTS)
    // =========================================================================
    if (pathname === '/api/comets' && method === 'POST') {
      if (!currentUser || (currentUser.role !== 'teacher' && currentUser.role !== 'admin')) {
        return sendJson(res, 403, { error: 'Only Teachers and Administrators can launch Comets.' });
      }
      const body = await parseBody(req);
      if (!body.title || !body.description || !body.event_date || !body.location) {
        return sendJson(res, 400, { error: 'Comet title, description, event date, and location are required.' });
      }

      const comet = await store.createComet(body, currentUser);
      await store.logActivity(currentUser, 'COMET_LAUNCHED', `Published comet "${comet.title}" (${comet.event_type})`, 'comet', comet.id);
      return sendJson(res, 201, { comet });
    }

    if (pathname.startsWith('/api/comets/') && method === 'DELETE') {
      if (!currentUser || (currentUser.role !== 'teacher' && currentUser.role !== 'admin')) {
        return sendJson(res, 403, { error: 'Unauthorized.' });
      }
      const cometId = pathname.split('/')[3];
      await store.deleteComet(cometId);
      await store.logActivity(currentUser, 'COMET_DELETED', `Removed comet ${cometId}`, 'comet', cometId);
      return sendJson(res, 200, { deleted: true });
    }

    // =========================================================================
    // NOTIFICATIONS ENDPOINTS
    // =========================================================================
    if (pathname === '/api/notifications' && method === 'GET') {
      if (!currentUser) return sendJson(res, 401, { error: 'Authentication required.' });
      const notifications = await store.getNotifications(currentUser.id);
      return sendJson(res, 200, { notifications });
    }

    if (pathname === '/api/notifications/read' && method === 'POST') {
      if (!currentUser) return sendJson(res, 401, { error: 'Authentication required.' });
      const body = await parseBody(req);
      await store.markNotificationsRead(currentUser.id, body.id);
      return sendJson(res, 200, { success: true });
    }

    // =========================================================================
    // COSMO AI ASSISTANT ENDPOINT
    // =========================================================================
    if (pathname === '/api/cosmo/chat' && method === 'POST') {
      const body = await parseBody(req);
      const result = await generateCosmoResponse(body.message || '', currentUser);
      return sendJson(res, 200, result);
    }

    // =========================================================================
    // ADMIN & TEACHER USER MANAGEMENT + MODERATION ENDPOINTS
    // =========================================================================
    if (pathname === '/api/admin/overview' && method === 'GET') {
      if (!currentUser || (currentUser.role !== 'admin' && currentUser.role !== 'teacher')) {
        return sendJson(res, 403, { error: 'Restricted to Universe Administrators and Galaxy Mentors.' });
      }
      return sendJson(res, 200, await store.getAdminOverview());
    }

    if (pathname === '/api/users/teachers' && method === 'POST') {
      if (!currentUser || currentUser.role !== 'admin') {
        return sendJson(res, 403, {
          error: 'Access Denied: Only Universe Administrators can create Teacher accounts.',
        });
      }
      const body = await parseBody(req);
      if (!body.name || !body.email) {
        return sendJson(res, 400, { error: 'Teacher name and email address are required.' });
      }

      const existing = await store.getFullUserByEmail(body.email);
      if (existing) {
        return sendJson(res, 400, { error: 'A user with that email address already exists.' });
      }

      const { teacher, tempPassword } = await store.createTeacher(body);
      await store.logActivity(
        currentUser,
        'TEACHER_CREATED',
        `Created teacher account for ${teacher.name} (${teacher.teacher_code})`,
        'user',
        teacher.id
      );

      return sendJson(res, 201, { teacher, tempPassword });
    }

    if (pathname === '/api/users/students' && method === 'POST') {
      if (!currentUser || (currentUser.role !== 'admin' && currentUser.role !== 'teacher')) {
        return sendJson(res, 403, {
          error: 'Only Administrators and Teachers can create Student Explorer accounts.',
        });
      }
      const body = await parseBody(req);
      if (!body.name || !body.email) {
        return sendJson(res, 400, { error: 'Student name and email address are required.' });
      }

      const existing = await store.getFullUserByEmail(body.email);
      if (existing) {
        return sendJson(res, 400, { error: 'A user with that email address already exists.' });
      }

      const { student, tempPassword } = await store.createStudent(body, currentUser);
      await store.logActivity(
        currentUser,
        'STUDENT_CREATED',
        `Created student account for ${student.name} (${student.grade})`,
        'user',
        student.id
      );

      return sendJson(res, 201, { student, tempPassword });
    }

    if (pathname.startsWith('/api/users/') && pathname.endsWith('/remove-galaxy') && method === 'POST') {
      if (!currentUser || (currentUser.role !== 'admin' && currentUser.role !== 'teacher')) {
        return sendJson(res, 403, { error: 'Only Administrators and Teachers can remove students from a galaxy.' });
      }
      const targetId = pathname.split('/')[3];
      const targetUser = await store.getFullUserById(targetId);
      if (!targetUser) return sendJson(res, 404, { error: 'User not found.' });
      const body = await parseBody(req);
      if (!body.galaxy_id) return sendJson(res, 400, { error: 'galaxy_id is required.' });
      const galaxy = await store.getGalaxyById(body.galaxy_id);
      if (!galaxy) return sendJson(res, 404, { error: 'Galaxy not found.' });

      if (currentUser.role !== 'admin' && targetUser.created_by !== currentUser.id && galaxy.teacher_id !== currentUser.id) {
        return sendJson(res, 403, { error: 'Teachers can only remove students they created or from galaxies they head.' });
      }

      await store.removeStudentFromGalaxy(targetId, body.galaxy_id);
      await store.createNotification({
        recipientId: targetId,
        type: 'galaxy',
        title: 'Removed from Galaxy',
        message: `You have been removed from ${galaxy.name} by ${currentUser.name}.`,
        entityType: 'galaxy',
        entityId: body.galaxy_id,
        link: '/cosmic-map',
      });
      await store.logActivity(currentUser, 'GALAXY_MEMBER_REMOVED', `Removed ${targetUser.name} from ${galaxy.name}`, 'galaxy', body.galaxy_id);
      return sendJson(res, 200, { removed: true });
    }

    if (pathname.startsWith('/api/users/') && method === 'PUT') {
      if (!currentUser || (currentUser.role !== 'admin' && currentUser.role !== 'teacher')) {
        return sendJson(res, 403, { error: 'Only Administrators and Teachers can modify accounts.' });
      }
      const targetId = pathname.split('/')[3];
      const targetUser = await store.getFullUserById(targetId);
      if (!targetUser) return sendJson(res, 404, { error: 'User not found.' });

      if (currentUser.role === 'teacher' && targetUser.created_by !== currentUser.id) {
        return sendJson(res, 403, { error: 'Teachers can only suspend or activate student accounts they created.' });
      }

      const body = await parseBody(req);
      const safeBody = currentUser.role === 'admin' ? body : { account_status: body.account_status };
      const updatedUser = await store.updateUserAdmin(targetId, safeBody);

      if (safeBody.account_status) {
        await store.logActivity(
          currentUser,
          'ACCOUNT_STATUS_CHANGED',
          `Changed account status of ${targetUser.name} to ${safeBody.account_status}`,
          'user',
          targetId
        );
      }
      if (safeBody.reset_password) {
        await store.logActivity(currentUser, 'PASSWORD_RESET', `Reset password for ${targetUser.name}`, 'user', targetId);
      }

      return sendJson(res, 200, { user: updatedUser });
    }

    if (pathname.startsWith('/api/users/') && method === 'DELETE') {
      if (!currentUser || currentUser.role !== 'admin') {
        return sendJson(res, 403, { error: 'Only Universe Administrators can delete accounts.' });
      }
      const targetId = pathname.split('/')[3];
      if (targetId === currentUser.id) {
        return sendJson(res, 400, { error: 'You cannot delete your own administrator account.' });
      }
      const targetUser = await store.getFullUserById(targetId);
      if (!targetUser) return sendJson(res, 404, { error: 'User not found.' });
      if (targetUser.role === 'admin') {
        return sendJson(res, 403, { error: 'Administrator accounts cannot be deleted.' });
      }
      await store.deleteUser(targetId);
      await store.logActivity(
        currentUser,
        'USER_DELETED',
        `Deleted ${targetUser.role} account for ${targetUser.name} (${targetUser.email})`,
        'user',
        targetId
      );
      return sendJson(res, 200, { deleted: true });
    }

    if (pathname === '/api/admin/moderate' && method === 'POST') {
      if (!currentUser || currentUser.role !== 'admin') {
        return sendJson(res, 403, { error: 'Only Universe Administrators can execute universe-wide moderation.' });
      }
      const body = await parseBody(req);
      const { mission_id, action, reason } = body;
      const mission = await store.getMissionById(mission_id);
      if (!mission) return sendJson(res, 404, { error: 'Submission not found.' });

      await store.moderateMission(mission_id, action, reason);
      if (action === 'flag') {
        await store.logActivity(currentUser, 'SUBMISSION_FLAGGED', `Flagged mission "${mission.title}"`, 'mission', mission_id);
      } else if (action === 'unflag') {
        await store.logActivity(currentUser, 'SUBMISSION_UNFLAGGED', `Cleared flag on "${mission.title}"`, 'mission', mission_id);
      } else if (action === 'remove') {
        await store.logActivity(currentUser, 'SUBMISSION_REMOVED', `Removed mission "${mission.title}" from Omniverse`, 'mission', mission_id);
      }

      return sendJson(res, 200, { success: true });
    }

    if (pathname === '/api/admin/settings' && method === 'PUT') {
      if (!currentUser || currentUser.role !== 'admin') {
        return sendJson(res, 403, { error: 'Only Universe Administrators can update Supernova thresholds.' });
      }
      const body = await parseBody(req);
      const thresholds = await store.updateThresholds(body);
      await store.logActivity(
        currentUser,
        'THRESHOLDS_UPDATED',
        `Updated Stellar Energy thresholds (Bright: ${thresholds.bright}, Radiant: ${thresholds.radiant}, Supernova: ${thresholds.supernova})`,
        'system',
        'settings'
      );

      return sendJson(res, 200, { thresholds });
    }

    // =========================================================================
    // UNKNOWN API ROUTE GUARD (never fall through to SPA index.html)
    // =========================================================================
    if (pathname.startsWith('/api/')) {
      return sendJson(res, 404, {
        error: `API endpoint not found: ${method} ${pathname}. Restart your Node server if you recently updated server.js.`,
      });
    }

    // =========================================================================
    // LAUNCH CEREMONY PAGE (/launch)
    // =========================================================================
    if (pathname === '/launch' || pathname === '/launch/' || pathname === '/launch/index.html') {
      const launchHtml = path.join(__dirname, 'launch', 'index.html');
      if (fs.existsSync(launchHtml)) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        return fs.createReadStream(launchHtml).pipe(res);
      }
    }
    if (pathname === '/launch/styles.css') {
      const launchCss = path.join(__dirname, 'launch', 'styles.css');
      if (fs.existsSync(launchCss)) {
        res.writeHead(200, {
          'Content-Type': 'text/css; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        return fs.createReadStream(launchCss).pipe(res);
      }
    }

    // =========================================================================
    // LANDING PAGE AT ROOT (/) & MAIN OMNIVERSE APP AT /app
    // =========================================================================
    if (pathname === '/' || pathname === '/index.html' || pathname === '/landing' || pathname === '/landing/') {
      const rootLandingHtml = path.join(__dirname, 'index.html');
      if (fs.existsSync(rootLandingHtml)) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        return fs.createReadStream(rootLandingHtml).pipe(res);
      }
    }

    const publicDir = path.join(__dirname, 'public');
    if (pathname === '/app' || pathname === '/app/') {
      const appHtml = path.join(publicDir, 'index.html');
      if (fs.existsSync(appHtml)) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
          'Referrer-Policy': 'no-referrer-when-downgrade',
        });
        return fs.createReadStream(appHtml).pipe(res);
      }
    }

    // =========================================================================
    // STATIC ASSETS & SPA FRONTEND SERVING
    // =========================================================================
    let filePath = path.join(publicDir, pathname);

    if (!filePath.startsWith(publicDir)) {
      res.writeHead(403);
      return res.end('Forbidden');
    }

    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      const ext = path.extname(filePath).toLowerCase();
      const mimeTypes = {
        '.html': 'text/html; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.js': 'application/javascript; charset=utf-8',
        '.json': 'application/json; charset=utf-8',
        '.svg': 'image/svg+xml',
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.webp': 'image/webp',
        '.gif': 'image/gif',
        '.pdf': 'application/pdf',
        '.zip': 'application/zip',
        '.txt': 'text/plain; charset=utf-8',
        '.md': 'text/plain; charset=utf-8',
        '.csv': 'text/csv; charset=utf-8',
        '.wav': 'audio/wav',
        '.mp3': 'audio/mpeg',
        '.ogg': 'audio/ogg',
        '.m4a': 'audio/mp4',
        '.mp4': 'video/mp4',
        '.ico': 'image/x-icon',
      };
      res.writeHead(200, {
        'Content-Type': mimeTypes[ext] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
      });
      return fs.createReadStream(filePath).pipe(res);
    }

    const indexHtml = path.join(publicDir, 'index.html');
    if (fs.existsSync(indexHtml)) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      return fs.createReadStream(indexHtml).pipe(res);
    }

    res.writeHead(404);
    res.end('Not Found');
  } catch (err) {
    console.error('Server error:', err);
    sendJson(res, 500, { error: err.message || 'Internal Omniverse Server Error' });
  }
});

if (require.main === module) {
  store.init().then(() => {
    server.listen(PORT, () => {
      console.log(`RAKS OMNIVERSE Server orbiting at http://localhost:${PORT} [${store.getStorageMode()}]`);
    });
  });
}
module.exports = { server, store };
