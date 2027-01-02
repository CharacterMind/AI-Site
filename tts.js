'use strict';

const { encode } = require('@msgpack/msgpack');
const fs = require('fs');
const path = require('path');

const SPACE_ID = 'ResembleAI/Chatterbox';
const TTS_TIMEOUT_MS = 50_000;
const FISH_TIMEOUT_MS = 110_000;
const DEFAULT_FISH_BASE = 'https://api.fish.audio';
const FISH_MODEL = 's3-pro-free';
const MAX_TEXT_CHARS = 600;
const MAX_REF_BYTES = 2 * 1024 * 1024;
const MAX_REFS = 4;
const MAX_REFS_TOTAL_BYTES = 3 * 1024 * 1024;
const DEFAULT_ENDPOINT = '/generate_tts_audio';
const POPPY_REF_TEXT =
  "You try to escape? He'll kill you before you ever reach that front door. He's the reason I was trapped in that god-awful case for so long. You have no idea the things he's done. Let me help you kill him. Let me help you save everyone.";

const DEFAULT_PARAMS = {
  text: 'text_input',
  audio: 'audio_prompt_path_input',
  exaggeration: 'exaggeration_input',
  temperature: 'temperature_input',
  seed: 'seed_num_input',
  cfg: 'cfgw_input',
  vad: 'vad_trim_input',
  refText: '',
};

let cachedClient = {
  token: null,
  client: null,
  endpoint: DEFAULT_ENDPOINT,
  params: { ...DEFAULT_PARAMS },
};

function hfToken() {
  const value = process.env.HF_TOKEN;
  return typeof value === 'string' ? value.trim() : '';
}

function fishApiKey() {
  const value = process.env.FISH_API_KEY;
  return typeof value === 'string' ? value.trim() : '';
}

function fishBaseUrl() {
  const value = process.env.FISH_BASE_URL;
  if (typeof value === 'string' && value.trim()) return value.trim().replace(/\/+$/, '');
  return DEFAULT_FISH_BASE;
}

function ttsConfigured() {
  return Boolean(hfToken());
}

function fishConfigured() {
  return Boolean(fishApiKey());
}


// Unlimited character voices: reference clips live in this repo under voices/,
// sent inline to Fish on each request. No Fish voice slots are used, so any
// number of characters can be voiced. Add a character = drop in voices/<id>.mp3
// and one line here.
const VOICE_REFS = {
  mommy: [
    { file: 'mommy-ref-1.mp3', text: "A new playmate! It's been so long. Isn't this exciting? Mommy loves that idea! You're going to have so much fun." },
    { file: 'mommy-ref-2.mp3', text: 'Obey the rules, sweetie. Mommy hates cheaters. How dare you disobey me! I will find you!' },
    { file: 'mommy-ref-3.mp3', text: "They called me Mommy because I was the closest thing they ever had to one. They left Mommy to die alone. Mommy didn't deserve that." },
  ],
  pj: [
    { file: 'pj-ref-1.mp3', text: 'Do you want to play with PJ?' },
    { file: 'pj-ref-2.mp3', text: 'Caterpillar or pug?' },
    { file: 'pj-ref-3.mp3', text: 'Bworlf, bworlf!' },
    { file: 'pj-ref-4.mp3', text: "Mmm, I'm hungry for some delicious bones. Do you have some bones for PJ?" },
  ],
  catnap: [
    { file: 'catnap-ref-1.mp3', text: "Leave Playcare, or I'm coming for you." },
    { file: 'catnap-ref-2.mp3', text: 'Come here... and find out...' },
    { file: 'catnap-ref-3.mp3', text: 'Theodore! My name... is Theodore!' },
    { file: 'catnap-ref-4.mp3', text: 'The name... the... the name... is CatNap.' },
  ],
  bubba: [
    { file: 'bubba-ref-1.mp3', text: "I'm Bubba Bubbaphant. Hey, I remember you!" },
    { file: 'bubba-ref-2.mp3', text: 'An elephant always remembers!' },
    { file: 'bubba-ref-3.mp3', text: 'Want to know what I remember about you?' },
  ],
  bobby: [
    { file: 'bobby-ref-1.mp3', text: "Hi, I'm Bobby BearHug. Wanna know how much I love you?" },
    { file: 'bobby-ref-2.mp3', text: 'I love you to the moon and back!' },
    { file: 'bobby-ref-3.mp3', text: "I'm crazy about you!" },
    { file: 'bobby-ref-4.mp3', text: "I'm lost without you." },
    { file: 'bobby-ref-5.mp3', text: "I've been lost a long time." },
    { file: 'bobby-ref-6.mp3', text: 'Please, take me with you this time.' },
    { file: 'bobby-ref-7.mp3', text: "You won't leave me, will you?" },
  ],
  hoppy: [
    { file: 'hoppy-ref-1.mp3', text: "I'm Hoppy Hopscotch! Wanna try hopping to the moon with me?" },
    { file: 'hoppy-ref-2.mp3', text: "On three with me! One, two, three! Heh, didn't get very far, did we?" },
    { file: 'hoppy-ref-3.mp3', text: "Again! One, two, three! Nope, still didn't make it." },
    { file: 'hoppy-ref-4.mp3', text: "Listen, this won't stop until we make it to the moon!" },
    { file: 'hoppy-ref-5.mp3', text: "One, two... Oh no, don't look at your feet! None of that matters! Again, again!" },
  ],
  crafty: [
    { file: 'crafty-ref-1.mp3', text: "Hi, I'm CraftyCorn. Can you help me with my painting? Pass me the blue please." },
    { file: 'crafty-ref-2.mp3', text: 'Thanks! Now, can you give me some red?' },
    { file: 'crafty-ref-3.mp3', text: 'More red, please!' },
    { file: 'crafty-ref-4.mp3', text: "Out? But we can't be out." },
    { file: 'crafty-ref-5.mp3', text: "You're hiding more red from me. I know you are." },
  ],
  kickin: [
    { file: 'kickin-ref-1.mp3', text: "Hey, I'm KickinChicken. Wanna go outside and hang out?" },
    { file: 'kickin-ref-2.mp3', text: "It's looking pretty bad outside!" },
    { file: 'kickin-ref-3.mp3', text: "I've never been outside before." },
    { file: 'kickin-ref-4.mp3', text: "Will you come with me? I'm scared." },
    { file: 'kickin-ref-5.mp3', text: "Here, follow me. I'll step out first." },
  ],
  picky: [
    { file: 'picky-ref-1.mp3', text: "Hi there! I'm PickyPiggy! Let's eat!" },
    { file: 'picky-ref-2.mp3', text: 'Roast beef? Delicious!' },
    { file: 'picky-ref-3.mp3', text: 'Grilled chicken? Down the hatch!' },
    { file: 'picky-ref-4.mp3', text: 'Seared elephant? Yum!' },
    { file: 'picky-ref-5.mp3', text: 'Flayed unicorn?' },
    { file: 'picky-ref-6.mp3', text: 'Still hungry. Hey, what do you say you and I be friends?' },
  ],
  delight: [
    { file: 'delight-ref-1.mp3', text: 'Hello students! Find my sisters and I to learn facts across a variety of subjects. Press my button to hear some facts on anatomy.' },
    { file: 'delight-ref-2.mp3', text: 'Did you know that there are 60,000 miles of blood vessels in the human body? For comparison, the Earth around the equator is almost 25,000 miles!' },
    { file: 'delight-ref-3.mp3', text: 'The smallest bone in your body is the stapes in your ear. Still, damage it and you risk losing your hearing.' },
    { file: 'delight-ref-4.mp3', text: 'Want to learn more about human organs? Pay close attention in class.' },
  ],
  doey: [
    { file: 'doey-ref-1.mp3', text: 'I heard what you did above. What you survived. If it is all true, then we need your help. The voice out there, the one in the prison, they called him the Doctor.' },
  ],
  piano: [
    { file: 'piano-ref-1.mp3', text: "Hello! I'm Pianosaurus!" },
    { file: 'piano-ref-2.mp3', text: 'I used to be in a band, then the asteroid hit.' },
    { file: 'piano-ref-3.mp3', text: "Wanna hear a little song that I've made just for you? It goes a little something like this." },
  ],
  yarnaby: [
    { file: 'yarnaby-ref-1.mp3', text: 'The name is Yarnaby. Would you warn-a-be my friend?' },
    { file: 'yarnaby-ref-2.mp3', text: 'Brushy brushy!' },
    { file: 'yarnaby-ref-3.mp3', text: 'Yarnaby loves you!' },
    { file: 'yarnaby-ref-4.mp3', text: 'All of my friends are here, and we are going to have so much fun together!' },
    { file: 'yarnaby-ref-5.mp3', text: 'Without someone like you to love, why, I think I would just come apart at the seams.' },
  ],
  doctor: [
    { file: 'doctor-ref-1.mp3', text: "Hmm, now what's this? Do I feel something squirming its way beneath my skin? An invasive, foreign little germ, after all this time? Ah, but I see... you. Well, little germ, let's make a game of you." },
    { file: 'doctor-ref-2.mp3', text: "You've blundered along the shadows above, and only managed to squirm all the way down here by the bare skin of your teeth. There are no shadows here that will be of use to you. Not even the ground beneath your feet is yours. There are no places you can hide. Not from me." },
    { file: 'doctor-ref-3.mp3', text: 'The subject scrambles for an advantage. They appear lost and disoriented. Heavy breathing is indicative of fear. And rightly so.' },
    { file: 'doctor-ref-4.mp3', text: "Let's test the response to said fear when pushed into action." },
    { file: 'doctor-ref-5.mp3', text: 'I have seen enough. Thank you. You may proceed.' },
    { file: 'doctor-ref-6.mp3', text: 'You know, I never thought I would see another like you. A human. Certainly not an employee like you. But something makes you different.' },
  ],
  giblet: [
    { file: 'giblet-ref-1.mp3', text: 'Get off! Hey, get off! Shhh.' },
    { file: 'giblet-ref-2.mp3', text: 'You alright? Huh, you are not, you are the one they have been talking about!' },
    { file: 'giblet-ref-3.mp3', text: 'The one who put Mommy in the grinder? Who gave the cat a nap?' },
    { file: 'giblet-ref-4.mp3', text: 'Down here, they are calling you the Playtime Butcher.' },
    { file: 'giblet-ref-5.mp3', text: 'What are you doing all the way down here? Is Poppy, I mean, you were with her, right?' },
    { file: 'giblet-ref-6.mp3', text: 'And the rest of them, up at Safe Haven? I heard things.' },
    { file: 'giblet-ref-7.mp3', text: 'We cannot stay here. I got a place. Just follow me.' },
  ],
  gracie: [
    { file: 'gracie-ref-1.mp3', text: 'The friends all love this game. Drop the blocks into the correct hole.' },
    { file: 'gracie-ref-2.mp3', text: 'Hey there, wonderful! Do you want to feel comfortable? Do you want to feel safe?' },
    { file: 'gracie-ref-3.mp3', text: 'Let us give ourselves a big hug. How does that feel?' },
    { file: 'gracie-ref-4.mp3', text: 'It is too squishy, right? All that meat and bone. Yuck!' },
    { file: 'gracie-ref-5.mp3', text: 'Would it not feel nicer to be made of felt and fluff?' },
    { file: 'gracie-ref-6.mp3', text: 'Let us hug our Huggy and Kissy toys. Do they not feel so soft?' },
    { file: 'gracie-ref-7.mp3', text: 'I wish I could be soft like Huggy and Kissy. Do you not?' },
  ],
  prototype: [
    { file: "voices/prototype-ref-1.mp3", text: "I built us a home and kept us safe. And you repaid me by bringing in an outsider." },
    { file: "voices/prototype-ref-2.mp3", text: "I had hoped your time in the case would help you see reason." },
    { file: "voices/prototype-ref-3.mp3", text: "I see now, this was my fault." },
    { file: "voices/prototype-ref-4.mp3", text: "You act like a child because a child is what they made you." },
    { file: "voices/prototype-ref-5.mp3", text: "Don't be afraid. I can fix you, Poppy. I can make you better." },
    { file: "voices/prototype-ref-6.mp3", text: "And you... the outsider. Butcher, they call you. Shall we see what you look like wrongside out?" },
  ],
  lily: [
    { file: 'lily-ref-1.mp3', text: 'Well, that is not a nice thing to say, Candy.' },
    { file: 'lily-ref-2.mp3', text: 'What is a nicer way to tell a friend that they smell like gore?' },
    { file: 'lily-ref-3.mp3', text: 'Now? No, no, no. We have to set up for the party.' },
    { file: 'lily-ref-4.mp3', text: 'Can you be a good toy and bring me the crumpets from the oven in the basement?' },
    { file: 'lily-ref-5.mp3', text: 'Oh, he is going to love these! Let us set the mood with a little music.' },
  ],
  kissy: [{ file: 'kissy.mp3', text: 'Preparing for departure in 3, 2, 1! Choo-choo!' }],
  huggy: [{ file: 'huggy.mp3', text: 'A hug a day keeps the monsters away!' }],
  poppy: [
    { file: 'poppy-ref-1.mp3', text: "The Prototype knows we're coming by now. You try to escape, he'll kill you before you ever reach that front door. He's the reason I was trapped in that god-awful case for so long." },
    { file: 'poppy-ref-2.mp3', text: "You have no idea the things he's done. Let me help you kill him. Let me help you save everyone." },
    { file: 'poppy-ref-3.mp3', text: "We've all seen you, how capable you are. You killed Huggy, you killed Mommy, you freed me. You are perfect for this." },
  ],
};
const voiceRefCache = {};
function voiceRefsFor(character) {
  const entries = VOICE_REFS[character];
  if (!entries) return null;
  if (!voiceRefCache[character]) {
    voiceRefCache[character] = entries.map((entry) => ({
      audio: fs.readFileSync(path.join(__dirname, 'voices', entry.file)),
      text: entry.text,
    }));
  }
  return voiceRefCache[character];
}

function fishReferenceId(character) {
  // Per-character trained Fish voice models. Default (Poppy) uses
  // FISH_REFERENCE_ID; Huggy uses FISH_REFERENCE_ID_HUGGY.
  if (character === 'bunzo') return '2070e2fd34144998ae618bb5c06b6147';
  if (character === 'dogday') return 'c01378cbb7f94b5f8ac2de1d73b3bb8e';
  if (VOICE_REFS[character]) return '';
  const envName = character === 'huggy' ? 'FISH_REFERENCE_ID_HUGGY' : 'FISH_REFERENCE_ID';
  const value = process.env[envName];
  return typeof value === 'string' ? value.trim() : '';
}

function shortDetail(err) {
  const raw = err && err.message ? String(err.message) : 'TTS request failed';
  const token = hfToken();
  const fishKey = fishApiKey();
  let text = raw.replace(/\s+/g, ' ').trim();
  if (token) text = text.split(token).join('[redacted]');
  if (fishKey) text = text.split(fishKey).join('[redacted]');
  text = text.replace(/hf_[A-Za-z0-9]+/g, '[redacted]');
  if (text.length > 180) text = `${text.slice(0, 177)}...`;
  return text || 'TTS request failed';
}

function decodeBase64Audio(refB64, label) {
  if (typeof refB64 !== 'string' || !refB64.trim()) {
    return { error: `${label} is required and must be a base64 string` };
  }
  let payload = refB64.trim();
  const comma = payload.indexOf(',');
  if (payload.startsWith('data:') && comma !== -1) {
    payload = payload.slice(comma + 1);
  }
  payload = payload.replace(/\s+/g, '');
  if (!payload || /[^A-Za-z0-9+/=]/.test(payload)) {
    return { error: `${label} must be valid base64` };
  }
  let buffer;
  try {
    buffer = Buffer.from(payload, 'base64');
  } catch {
    return { error: `${label} must be valid base64` };
  }
  if (!buffer.length) {
    return { error: `${label} decoded to empty audio` };
  }
  return { buffer };
}

function decodeRefAudio(refB64) {
  const decoded = decodeBase64Audio(refB64, 'ref_b64');
  if (decoded.error) return decoded;
  if (decoded.buffer.length > MAX_REF_BYTES) {
    return { error: 'reference audio exceeds 2 MB decoded' };
  }
  return decoded;
}

function validateRefs(refs) {
  if (!Array.isArray(refs)) {
    return { error: 'refs must be an array' };
  }
  if (refs.length < 1 || refs.length > MAX_REFS) {
    return { error: 'refs must contain 1-4 items' };
  }
  const decodedRefs = [];
  let total = 0;
  for (let i = 0; i < refs.length; i += 1) {
    const item = refs[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { error: `refs[${i}] must be an object` };
    }
    if (typeof item.text !== 'string') {
      return { error: `refs[${i}].text must be a string` };
    }
    const decoded = decodeBase64Audio(item.b64, `refs[${i}].b64`);
    if (decoded.error) return decoded;
    total += decoded.buffer.length;
    if (total > MAX_REFS_TOTAL_BYTES) {
      return { error: 'refs decoded audio exceeds 3 MB total' };
    }
    decodedRefs.push({ audio: decoded.buffer, text: item.text });
  }
  return { refs: decodedRefs };
}

function validateTtsBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'Request body must be a JSON object' };
  }
  if (typeof body.text !== 'string') {
    return { error: 'text is required and must be a string' };
  }
  if (body.text.length < 1 || body.text.length > MAX_TEXT_CHARS) {
    return { error: 'text must be 1-600 characters' };
  }
  const text = body.text.trim();
  if (!text) {
    return { error: 'text must be 1-600 characters' };
  }
  if (body.ref_mime !== 'audio/mpeg') {
    return { error: 'ref_mime must be audio/mpeg' };
  }
  const decoded = decodeRefAudio(body.ref_b64);
  if (decoded.error) return decoded;
  let allowSlow = false;
  if (body.allow_slow !== undefined) {
    if (typeof body.allow_slow !== 'boolean') {
      return { error: 'allow_slow must be a boolean' };
    }
    allowSlow = body.allow_slow;
  }
  let refText = POPPY_REF_TEXT;
  if (body.ref_text !== undefined) {
    if (typeof body.ref_text !== 'string') {
      return { error: 'ref_text must be a string' };
    }
    refText = body.ref_text;
  }
  let refs = null;
  if (body.refs !== undefined) {
    const validatedRefs = validateRefs(body.refs);
    if (validatedRefs.error) return validatedRefs;
    refs = validatedRefs.refs;
  }
  return { text, audio: decoded.buffer, mimeType: 'audio/mpeg', allowSlow, refText, refs };
}

function remainingMs(deadline) {
  return Math.max(1, deadline - Date.now());
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(label || 'TTS timed out');
      err.code = 'timeout';
      reject(err);
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function pickParam(parameters, matcher, fallback) {
  const found = parameters.find((item) => matcher(item));
  return (found && found.parameter_name) || fallback;
}

function resolveApi(apiInfo) {
  const named = apiInfo && apiInfo.named_endpoints ? apiInfo.named_endpoints : {};
  const endpoint =
    Object.keys(named).find((name) => /generate_tts_audio|tts/i.test(name)) ||
    Object.keys(named)[0] ||
    DEFAULT_ENDPOINT;
  const parameters = (named[endpoint] && named[endpoint].parameters) || [];
  return {
    endpoint,
    params: {
      text: pickParam(parameters, (p) => /text/i.test(p.parameter_name || p.label || ''), DEFAULT_PARAMS.text),
      audio: pickParam(
        parameters,
        (p) => p.component === 'Audio' || /audio|ref/i.test(p.parameter_name || ''),
        DEFAULT_PARAMS.audio
      ),
      exaggeration: pickParam(
        parameters,
        (p) => /exagger/i.test(p.parameter_name || p.label || ''),
        DEFAULT_PARAMS.exaggeration
      ),
      temperature: pickParam(
        parameters,
        (p) => /temp/i.test(p.parameter_name || p.label || ''),
        DEFAULT_PARAMS.temperature
      ),
      seed: pickParam(parameters, (p) => /seed/i.test(p.parameter_name || p.label || ''), DEFAULT_PARAMS.seed),
      cfg: pickParam(parameters, (p) => /cfg|pace/i.test(p.parameter_name || p.label || ''), DEFAULT_PARAMS.cfg),
      vad: pickParam(parameters, (p) => /vad/i.test(p.parameter_name || p.label || ''), DEFAULT_PARAMS.vad),
      refText: pickParam(
        parameters,
        (p) => {
          const name = `${p.parameter_name || ''} ${p.label || ''}`;
          return (
            /ref[_ ]?text|reference[_ ]?(text|transcript)|transcript|prompt[_ ]?text/i.test(name) &&
            !/audio/i.test(p.parameter_name || '')
          );
        },
        DEFAULT_PARAMS.refText
      ),
    },
  };
}

async function loadGradio() {
  return import('@gradio/client');
}

async function getClient(token, deadline) {
  if (cachedClient.client && cachedClient.token === token) {
    return cachedClient;
  }
  const { Client } = await loadGradio();
  const client = await withTimeout(
    Client.connect(SPACE_ID, { hf_token: token, token }),
    remainingMs(deadline),
    'Timed out connecting to the TTS Space'
  );
  let resolved = { endpoint: DEFAULT_ENDPOINT, params: { ...DEFAULT_PARAMS } };
  try {
    const api = await withTimeout(client.view_api(), remainingMs(deadline), 'Timed out reading the TTS Space API');
    resolved = resolveApi(api);
  } catch {
    // Keep the known Chatterbox endpoint and argument names.
  }
  cachedClient = { token, client, ...resolved };
  return cachedClient;
}

function resetClientCache() {
  cachedClient = {
    token: null,
    client: null,
    endpoint: DEFAULT_ENDPOINT,
    params: { ...DEFAULT_PARAMS },
  };
}

function fileUrl(file) {
  if (!file) return '';
  if (typeof file === 'string') return file;
  if (typeof file.url === 'string' && file.url) return file.url;
  if (typeof file.path === 'string' && /^https?:\/\//i.test(file.path)) return file.path;
  return '';
}

function contentTypeFor(headerValue, bytes) {
  if (typeof headerValue === 'string' && headerValue.toLowerCase().startsWith('audio/')) {
    return headerValue.split(';')[0].trim();
  }
  if (bytes.length >= 12 && bytes.slice(0, 4).toString('ascii') === 'RIFF') return 'audio/wav';
  if (bytes.length >= 3 && bytes.slice(0, 3).toString('ascii') === 'ID3') return 'audio/mpeg';
  if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return 'audio/mpeg';
  return 'audio/wav';
}

async function downloadAudio(url, token, deadline) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), remainingMs(deadline));
  try {
    const response = await fetch(url, { headers, signal: controller.signal });
    if (!response.ok) {
      throw new Error(`Failed to download TTS audio (${response.status})`);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!bytes.length) throw new Error('TTS Space returned empty audio');
    return {
      bytes,
      contentType: contentTypeFor(response.headers.get('content-type'), bytes),
    };
  } catch (err) {
    if (err && err.name === 'AbortError') {
      const timeout = new Error('Timed out downloading TTS audio');
      timeout.code = 'timeout';
      throw timeout;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function mockWav() {
  const sampleRate = 8000;
  const samples = 800;
  const dataSize = samples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

function mockMp3() {
  return Buffer.from('ID3mock-fish-audio-mp3');
}

async function synthesizeFish({ text, audio, refText, refs, character }) {
  if (process.env.FISH_MOCK === '1') {
    return { bytes: mockMp3(), contentType: 'audio/mpeg' };
  }

  const key = fishApiKey();
  if (!key) {
    throw new Error('FISH_API_KEY is not configured');
  }

  const ownRefs = voiceRefsFor(character);
  const references = ownRefs
    ? ownRefs.map((item) => ({ audio: new Uint8Array(item.audio), text: item.text }))
    : Array.isArray(refs) && refs.length
      ? refs.map((item) => ({ audio: new Uint8Array(item.audio), text: item.text }))
      : [{ audio: new Uint8Array(audio), text: refText || POPPY_REF_TEXT }];
  // Prefer the trained Poppy voice model in Fish Audio when configured:
  // a reference_id model sounds closer to the character than zero-shot
  // reference clips guessed fresh on every request.
  const referenceId = fishReferenceId(character);
  const payload = encode(
    referenceId
      ? { text, format: 'mp3', reference_id: referenceId, latency: 'low', chunk_length: 300 }
      : { text, format: 'mp3', references, latency: 'low', chunk_length: 300 }
  );

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FISH_TIMEOUT_MS);
  try {
    const response = await fetch(`${fishBaseUrl()}/v1/tts`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        model: FISH_MODEL,
        'Content-Type': 'application/msgpack',
      },
      body: Buffer.from(payload),
      signal: controller.signal,
    });
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!response.ok) {
      throw new Error(`Fish Audio request failed (${response.status})`);
    }
    if (!bytes.length) {
      throw new Error('Fish Audio returned empty audio');
    }
    return { bytes, contentType: 'audio/mpeg' };
  } catch (err) {
    if (err && err.name === 'AbortError') {
      const timeout = new Error('Fish Audio timed out');
      timeout.code = 'timeout';
      throw timeout;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// When Hugging Face reports its ZeroGPU quota is exhausted, retrying it on
// every request only adds delay before the Fish fallback. Remember that for a
// while and go straight to Fish (when allowed) until the cooldown passes.
let hfQuotaCooldownUntil = 0;

function hfQuotaCooldownMs() {
  const value = Number(process.env.HF_QUOTA_COOLDOWN_MS);
  return Number.isFinite(value) && value >= 0 ? value : 6 * 60 * 60 * 1000;
}

function isHfQuotaError(err) {
  const message = String((err && err.message) || err || '');
  return /ZeroGPU|quota|exceeded your .* limit/i.test(message);
}

function hfInQuotaCooldown() {
  return Date.now() < hfQuotaCooldownUntil;
}

async function synthesizeSpeech({ text, audio, mimeType, refText }) {
  if (process.env.TTS_MOCK === 'quota') {
    throw new Error('You have exceeded your ZeroGPU runs limit.');
  }
  if (process.env.TTS_MOCK === 'fail') {
    throw new Error('Hugging Face TTS mock failure');
  }
  if (process.env.TTS_MOCK === '1') {
    return { bytes: mockWav(), contentType: 'audio/wav' };
  }

  const token = hfToken();
  if (!token) {
    const err = new Error('HF_TOKEN is not configured');
    err.code = 'not_configured';
    throw err;
  }

  const deadline = Date.now() + TTS_TIMEOUT_MS;
  try {
    const session = await getClient(token, deadline);
    const { handle_file } = await loadGradio();
    const blob = new Blob([audio], { type: mimeType || 'audio/mpeg' });
    const payload = {
      [session.params.text]: text,
      [session.params.audio]: handle_file(blob),
      [session.params.exaggeration]: 0.5,
      [session.params.temperature]: 0.8,
      [session.params.seed]: 0,
      [session.params.cfg]: 0.5,
    };
    if (session.params.vad) payload[session.params.vad] = false;
    if (session.params.refText) payload[session.params.refText] = refText || POPPY_REF_TEXT;

    const result = await withTimeout(
      session.client.predict(session.endpoint, payload),
      remainingMs(deadline),
      'TTS Space timed out'
    );
    const file = result && Array.isArray(result.data) ? result.data[0] : result && result.data;
    const url = fileUrl(file);
    if (!url) {
      throw new Error('TTS Space did not return an audio file');
    }
    return downloadAudio(url, token, deadline);
  } catch (err) {
    resetClientCache();
    throw err;
  }
}

async function synthesizeWithFallback({ text, audio, mimeType, allowSlow, refText, refs, character }) {
  if (((character === 'huggy' && fishReferenceId('huggy')) || character === 'mommy' || character === 'bunzo' || character === 'pj' || character === 'catnap' || character === 'bubba' || character === 'bobby' || character === 'dogday' || character === 'hoppy' || character === 'crafty' || character === 'kickin' || character === 'picky' || character === 'delight' || character === 'doey' || character === 'piano' || character === 'yarnaby' || character === 'doctor' || character === 'giblet' || character === 'gracie' || character === 'lily' || VOICE_REFS[character]) && fishApiKey()) {
    const result = await synthesizeFish({ text, audio, refText, refs, character });
    return { ...result, provider: 'fish' };
  }
  if (hfInQuotaCooldown()) {
    const quotaErr = new Error('Hugging Face ZeroGPU quota exhausted; in cooldown');
    quotaErr.code = 'hf_quota_cooldown';
    if (!allowSlow || !fishApiKey()) {
      throw quotaErr;
    }
    const result = await synthesizeFish({ text, audio, refText, refs, character });
    return { ...result, provider: 'fish' };
  }
  try {
    const result = await synthesizeSpeech({ text, audio, mimeType, refText });
    return { ...result, provider: 'hf' };
  } catch (hfErr) {
    if (isHfQuotaError(hfErr)) {
      hfQuotaCooldownUntil = Date.now() + hfQuotaCooldownMs();
    }
    if (!allowSlow || !fishApiKey()) {
      throw hfErr;
    }
    try {
      const result = await synthesizeFish({ text, audio, refText, refs, character });
      return { ...result, provider: 'fish' };
    } catch (fishErr) {
      throw new Error(`HF failed (${shortDetail(hfErr)}); Fish failed (${shortDetail(fishErr)})`);
    }
  }
}

module.exports = {
  SPACE_ID,
  TTS_TIMEOUT_MS,
  FISH_TIMEOUT_MS,
  FISH_MODEL,
  MAX_TEXT_CHARS,
  MAX_REF_BYTES,
  MAX_REFS,
  MAX_REFS_TOTAL_BYTES,
  POPPY_REF_TEXT,
  hfToken,
  fishApiKey,
  ttsConfigured,
  fishConfigured,
  shortDetail,
  validateTtsBody,
  synthesizeSpeech,
  synthesizeFish,
  synthesizeWithFallback,
  resetClientCache,
};
