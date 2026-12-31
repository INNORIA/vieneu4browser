/*!
 * vieneu4browser — engine/g2p.js
 *
 * Cổng văn bản→phoneme của VieNeu, port sang JS từ frontend CPU của VieNeu-TTS:
 *   normalizer (chuẩn hoá tiếng Việt: số, ngày giờ, tiền tệ, đơn vị, viết tắt)
 *   + SEA-G2P (tra từ điển IPA, ngữ cảnh Việt/Anh, fallback đánh vần).
 *
 * Nguồn: sea-g2p (Apache-2.0, pnnbao97) pinned 3c5acd8 — cùng revision wrapper
 * `vieneu` dùng; kiểm chứng bằng frontend_fixtures.json (33 mẫu oracle) —
 * chạy: node tools/g2p_parity_test.js.
 *
 * Phụ thuộc: engine/g2p_data.js (bảng sinh tự động) + engine/g2p_lexicon.tsv.
 * Classic script: dùng được trong Web Worker qua importScripts.
 */
(function (global) {
  'use strict';

  const data = () => global.G2P_DATA;
  let LEX = null;                       // Map<word, {local, english, top}>

  // ── Ký tự ─────────────────────────────────────────────────────────────────
  function isLetter(c) {
    if (c.length !== 1) return false;
    const p = c.charCodeAt(0);
    if (p < 128) return (p >= 65 && p <= 90) || (p >= 97 && p <= 122);
    return data().vietnamese_letters.indexOf(c) >= 0;
  }
  const isDigit = (c) => c.length === 1 && c >= '0' && c <= '9';
  const isWordChar = (c) => isLetter(c) || isDigit(c) || c === '_';
  const isMark = (c) => { const p = c.codePointAt(0); return p >= 0x300 && p <= 0x36f; };
  const isSpace = (c) => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f' || c === '\v';
  const isUpper = (c) => /[A-Z]/.test(c);
  const lower1 = (c) => c.toLowerCase();
  const lowercase = (s) => Array.from(s, lower1).join('');

  function punctRank(c) { return c === '?' ? 3 : c === '!' ? 2 : c === '.' ? 1 : 0; }
  const isPunct = (c) => c === ',' || c === '.' || c === '!' || c === '?';

  // `out` là MẢNG KÝ TỰ (giống List(u8) bên Zig); say() = wordPart: thêm ' '
  // giữa các từ, copy từng ký tự.
  function say(out, part) {
    if (!part) return;
    if (out.length) out.push(' ');
    for (const ch of part) out.push(ch);
  }

  // ── Chuẩn hoá Unicode: ghép dấu tiếng Việt + gập dấu Latin ngoại lai ──────
  function canonicalChar(c) {
    const cp = c.codePointAt(0);
    switch (cp) {
      case 0x2018: case 0x2019: return "'";
      case 0x2010: case 0x2011: case 0x2212: return '-';
      case 0x2013: case 0x2014: return ',';
      case 0x2026: case 0x2025: case 0x2024: return '.';
      case 0x27e8: return '(';
      case 0x27e9: return ')';
      case 0x2103: return '°C';
      case 0x2109: return '°F';
      case 0x201c: case 0x201d: case 0x201e: case 0x200d: case 0x2060:
      case 0xfeff: case 0x034f: case 0x180e: return '';
      case 0x00a0: case 0x200c: case 0x00ad: case 0x2028: case 0x2029:
      case 0x202f: case 0x205f: case 0x3000: return ' ';
    }
    if (cp >= 0x2000 && cp <= 0x200b) return ' ';
    if (cp <= 8 || cp === 11 || cp === 12 || (cp >= 14 && cp <= 31) || (cp >= 127 && cp <= 159)) return '';
    const fold = data().latin_fold[c];
    return fold !== undefined ? fold : c;
  }

  function canonicalize(raw) {
    const s = Array.from(raw);
    const out = [];
    const comp = data().compositions;
    let i = 0;
    while (i < s.length) {
      let c = s[i];
      const start = i;
      i += 1;
      if (i < s.length && isLetter(c) && isMark(s[i])) {
        const one = i + 1;
        const two = (one < s.length && isMark(s[one])) ? one + 1 : one;
        const key2 = s.slice(start, two).join('');
        const key1 = s.slice(start, one).join('');
        if (comp[key2] !== undefined) { c = comp[key2]; i = two; }
        else if (comp[key1] !== undefined) { c = comp[key1]; i = one; }
        while (i < s.length && isMark(s[i])) i += 1;
      }
      for (const ch of canonicalChar(c)) out.push(ch);
    }
    return out.join('');
  }

  // ── Từ điển IPA (SEA-G2P) ─────────────────────────────────────────────────
  const VI_VOWELS = 'aeiouyàáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵ';

  function lookup(word) {
    const row = LEX.get(word);
    return row || { local: '', english: '', top: false };
  }

  function readingPhone(r, lang) {
    if (lang === 'en' && r.english) return r.english;
    return r.local || r.english || '';
  }

  function hasAccent(word) {
    for (const c of word) if (c.length > 1 || c.charCodeAt(0) > 127) { if (isLetter(c)) return true; }
    return false;
  }

  function appendLetters(out, word, lang) {
    let acc = '';
    for (const c of word) acc += readingPhone(lookup(c), lang);
    say(out, acc);
  }

  /** Từ lạ: phân đoạn chi phí thấp nhất trên từ điển, không có thì đánh vần. */
  function unknown(out, word, lang) {
    const chars = Array.from(word);
    const n = chars.length;
    const path = new Array(n + 1);
    for (let k = 0; k <= n; k++) path[k] = { cost: Infinity, top: 0, from: 0, phone: '' };
    path[0].cost = 0;
    for (let from = 0; from < n; from++) {
      if (!isFinite(path[from].cost)) continue;
      let hasVowel = false, hasConsonant = false;
      const stop = Math.min(n, from + 32);
      for (let to = from + 1; to <= stop; to++) {
        const ch = chars[to - 1];
        if (VI_VOWELS.indexOf(ch) >= 0) hasVowel = true;
        else if (isLetter(ch)) hasConsonant = true;
        const piece = chars.slice(from, to).join('');
        const reading = (hasVowel && hasConsonant) ? lookup(piece) : { local: '', english: '', top: false };
        const phone = readingPhone(reading, lang);
        const len = to - from;
        if (!phone && len > 3) continue;
        let primary = 0, total = 0;
        for (const pc of phone) { if (pc === 'ˈ') primary++; else if (pc === 'ˌ') total++; }
        total += primary;
        const cost = path[from].cost + ((!phone || primary >= 2 || (len <= 4 && total >= 2)) ? 4 + len : 1);
        const top = path[from].top + (reading.top ? 1 : 0);
        const old = path[to];
        if (cost < old.cost || (cost === old.cost && (top > old.top || (top === old.top && from < old.from)))) {
          path[to] = { cost, top, from, phone };
        }
      }
    }
    const ends = [];
    let i = n;
    while (i !== 0) { ends.push(i); i = path[i].from; }
    ends.reverse();
    for (const end of ends) {
      const step = path[end];
      if (step.phone) say(out, step.phone);
      else appendLetters(out, chars.slice(step.from, end).join(''), lang);
    }
  }

  // ── Quét token + phân giải ngôn ngữ từng từ ───────────────────────────────
  const STOP_PUNCT = '.!?;:()[]{}';

  function findCloseEn(chars, from) {
    for (let i = from; i + 4 <= chars.length; i++) {
      if (chars.slice(i, i + 5).join('').toLowerCase() === '</en>') return i;
    }
    return -1;
  }

  const tokenStops = (t) => t.lang === 'punct' && STOP_PUNCT.indexOf(t.word) >= 0;

  function scan(tokens, s, explicit) {
    const chars = Array.from(s);
    let i = 0;
    while (i < chars.length) {
      if (!explicit && chars[i] === '<' && chars.slice(i, i + 4).join('').toLowerCase() === '<en>') {
        const end = findCloseEn(chars, i + 4);
        if (end >= 0) {
          scan(tokens, chars.slice(i + 4, end).join(''), true);
          i = end + 5;
          continue;
        }
      }
      const c = chars[i];
      const start = i;
      i += 1;
      if (!isWordChar(c)) {
        if (!isSpace(c)) tokens.push({ word: c, lang: 'punct', reading: null, explicit });
        continue;
      }
      while (i < chars.length) {
        const next = chars[i];
        if (isWordChar(next) || (next === "'" && i + 1 < chars.length && isWordChar(chars[i + 1]))) i += 1;
        else break;
      }
      const word = chars.slice(start, i).join('');
      const reading = lookup(word);
      let lang;
      if (explicit) lang = 'en';
      else if (reading.local && reading.english) lang = 'shared';
      else if (reading.local || (!reading.english && hasAccent(word))) lang = 'vi';
      else lang = 'en';
      tokens.push({ word, lang, reading, explicit });
    }
  }

  function propagate(tokens) {
    let fallback = 'en';
    for (const t of tokens) if (t.lang === 'vi') { fallback = 'vi'; break; }
    let i = 0;
    let left = null;
    while (i < tokens.length) {
      const t = tokens[i];
      if (t.lang !== 'shared') {
        if (tokenStops(t)) left = null;
        else if (t.lang !== 'punct') left = { lang: t.lang, distance: 1 };
        i += 1;
        continue;
      }
      const start = i;
      let bare = true;
      while (i < tokens.length && tokens[i].lang === 'shared') {
        const w = tokens[i].word;
        bare = bare && Array.from(w).length === 1;
        i += 1;
      }
      let right = null;
      let distance = 0;
      for (let j = i; j < tokens.length; j++) {
        const next = tokens[j];
        if (tokenStops(next)) break;
        if (next.lang === 'punct') continue;
        distance += 1;
        if (next.lang !== 'shared') { right = { lang: next.lang, distance }; break; }
      }
      let lang;
      if (left) {
        if (!right) lang = left.lang;
        else if (left.distance < right.distance) lang = left.lang;
        else if (left.distance > right.distance || bare) lang = right.lang;
        else lang = (left.lang === 'en' || right.lang === 'en') ? 'en' : 'vi';
      } else if (right) lang = right.lang;
      else lang = fallback;
      for (let j = start; j < i; j++) tokens[j].lang = lang;
      left = { lang, distance: 1 };
    }
  }

  function g2pPhonemize(text) {
    const tokens = [];
    scan(tokens, text, false);
    propagate(tokens);
    const out = [];
    for (const t of tokens) {
      if (t.lang === 'punct') {
        const ch = t.word[0];
        const p = (ch === ';' || ch === ':') ? ',' : ch;
        if (',.!?'.indexOf(p) < 0) continue;
        const last = out.length ? out[out.length - 1] : '';
        if (!out.length || last !== p || (p !== '.' && p !== ',')) out.push(p);
        continue;
      }
      let phone;
      if (t.lang === 'en' && !t.explicit && t.word === 'a') phone = 'ɐ';
      else phone = readingPhone(t.reading, t.lang);
      if (phone) say(out, phone);
      else unknown(out, t.word, t.lang);
    }
    return out.join('');
  }

  // ── Số / ngày giờ / tiền tệ / đơn vị ─────────────────────────────────────
  const DIGITS = ['không', 'một', 'hai', 'ba', 'bốn', 'năm', 'sáu', 'bảy', 'tám', 'chín'];

  function digitEnd(chars, start) {
    let end = start;
    while (end < chars.length && isDigit(chars[end])) end += 1;
    return end;
  }

  function digitWords(out, s, fractional) {
    const chars = Array.from(s);
    let acc = '';
    for (let j = 0; j < chars.length; j++) {
      const d = chars[j];
      if (fractional && d === '5' && j > 0 && j + 1 === chars.length && chars[j - 1] !== '0') acc += ' lăm';
      else acc += (acc ? ' ' : '') + DIGITS[+d];
    }
    say(out, acc);
  }

  function cardinal(out, s) {
    if (!s.length) return;
    if (s[0] === '0' || s.length > 15) return digitWords(out, s, false);
    const chars = Array.from(s);
    const words = [];
    let i = 0;
    while (i < chars.length) {
      const n = i === 0 ? (chars.length - 1) % 3 + 1 : 3;
      const u = +chars[i + n - 1];
      const t = n >= 2 ? +chars[i + n - 2] : 0;
      const h = n === 3 ? +chars[i] : 0;
      i += n;
      if (h === 0 && t === 0 && u === 0) continue;
      if (n === 3) words.push(DIGITS[h], 'trăm');
      if (t === 0) { if (n === 3 && u !== 0) words.push('lẻ'); }
      else if (t === 1) words.push('mười');
      else words.push(DIGITS[t], 'mươi');
      if (u !== 0) words.push(u === 1 && t > 1 ? 'mốt' : (u === 5 && t > 0 ? 'lăm' : DIGITS[u]));
      const group = Math.floor((chars.length - i) / 3);
      const unit = ['', 'nghìn', 'triệu'][group % 3];
      if (unit) words.push(unit);
      for (let k = 0; k < Math.floor(group / 3); k++) words.push('tỷ');
    }
    say(out, words.join(' '));
  }

  const trimLeadingZeros = (s) => s.replace(/^0+/, '') || '0';
  const trimTrailingZeros = (s) => s.replace(/0+$/, '');

  function numberComponents(out, chars, i, end, isDate) {
    if (end + 1 >= chars.length || !isDigit(chars[end + 1])) return end;
    const middle = digitEnd(chars, end + 1);
    const first = chars.slice(i, end).join('');
    const second = chars.slice(end + 1, middle).join('');
    const a1 = parseInt(first, 10) || 0;
    const a2 = parseInt(second, 10) || 0;
    const sep = chars[end];
    if (sep === '/') {
      const y = (middle + 1 < chars.length && chars[middle] === '/') ? digitEnd(chars, middle + 1) : middle;
      const hasYear = y > middle + 1 && y - middle <= 5;
      if ((hasYear || isDate) && a1 >= 1 && a1 <= 31 && a2 >= 1 && a2 <= 12) {
        if (!isDate) say(out, 'ngày');
        cardinal(out, trimLeadingZeros(first));
        say(out, 'tháng');
        if (a2 === 4) say(out, 'tư'); else cardinal(out, trimLeadingZeros(second));
        if (hasYear) {
          say(out, 'năm');
          cardinal(out, chars.slice(middle + 1, y).join(''));
        }
        return hasYear ? y : middle;
      }
      cardinal(out, first);
      say(out, 'trên');
      cardinal(out, second);
    } else if (sep === ':') {
      if (first.length <= 2 && a1 < 24 && second.length === 2 && a2 < 60) {
        cardinal(out, a1 === 0 ? '0' : trimLeadingZeros(first));
        say(out, 'giờ');
        cardinal(out, a2 === 0 ? '0' : trimLeadingZeros(second));
        say(out, 'phút');
      } else {
        cardinal(out, first);
        say(out, 'trên');
        cardinal(out, second);
      }
    } else if (sep === '-') {
      cardinal(out, first);
      say(out, 'đến');
      cardinal(out, second);
    } else return end;
    return middle;
  }

  function readNumber(out, chars, start, currency) {
    let i = start;
    if (chars[i] === '-' || chars[i] === '+') {
      const joined = out.join('');
      if (chars[i] === '+' || !joined.endsWith('âm')) say(out, chars[i] === '-' ? 'âm' : 'cộng');
      i += 1;
    }
    const end = digitEnd(chars, i);
    if (!currency) {
      const after = numberComponents(out, chars, i, end, readNumber.isDate);
      if (after !== end) return after;
    }
    let groupEnd = end;
    let grouped = chars.slice(i, end).join('');
    if (end - i <= 3) {
      while (groupEnd + 1 < chars.length && (chars[groupEnd] === '.' || chars[groupEnd] === ' ')) {
        const next = digitEnd(chars, groupEnd + 1);
        if (next - groupEnd !== 4) break;
        grouped += chars.slice(groupEnd + 1, next).join('');
        groupEnd = next;
      }
    }
    if (groupEnd === end && chars[i] === '0' && grouped.length >= 9) digitWords(out, grouped, false);
    else cardinal(out, grouped);

    let last = groupEnd;
    if (last + 1 < chars.length && (chars[last] === ',' || chars[last] === '.') && isDigit(chars[last + 1])) {
      const fracEnd = digitEnd(chars, last + 1);
      const frac = chars.slice(last + 1, fracEnd).join('');
      if (chars[last] === '.') {
        say(out, 'chấm');
        cardinal(out, frac);
      } else {
        const significant = trimTrailingZeros(frac);
        if (significant) {
          say(out, 'phẩy');
          digitWords(out, significant, true);
        }
      }
      last = fracEnd;
    }
    if (currency) { say(out, currency); return last; }
    if (last < chars.length) {
      const symbol = chars[last];
      const label = data().currency_symbols[symbol];
      if (label !== undefined) { say(out, label); return last + 1; }
    }
    let unitStart = last;
    while (unitStart < chars.length && (chars[unitStart] === ' ' || chars[unitStart] === '\t')) unitStart += 1;
    if (unitStart === chars.length) return last;
    if (chars[unitStart] === '%') { say(out, 'phần trăm'); return unitStart + 1; }
    if (chars[unitStart] === '°') {
      say(out, 'độ');
      const next = unitStart + 1;
      if (next < chars.length && (chars[next] === 'C' || chars[next] === 'F')
        && (next + 1 === chars.length || !isWordChar(chars[next + 1]))) {
        say(out, chars[next] === 'C' ? 'xê' : 'ép');
        return next + 1;
      }
      return next;
    }
    let unitEnd = unitStart;
    while (unitEnd < chars.length && /[A-Za-z0-9]/.test(chars[unitEnd])) unitEnd += 1;
    if (unitEnd === unitStart || (unitEnd < chars.length && isWordChar(chars[unitEnd]))) return last;
    const rawUnit = chars.slice(unitStart, unitEnd).join('');
    const key = lowercase(rawUnit);
    let finalKey = key;
    let exponentEnd = unitEnd;
    if (key.length < 8 && unitEnd < chars.length) {
      const exp = chars[unitEnd];
      const d = exp === '²' ? '2' : exp === '³' ? '3' : null;
      if (d) {
        finalKey = key + d;
        exponentEnd = unitEnd + 1;
      }
    }
    const units = data().units;
    if (units[finalKey] !== undefined) {
      if (unitStart === last && exponentEnd !== unitEnd) {
        say(out, units[key] !== undefined ? units[key] : rawUnit);
        say(out, finalKey.endsWith('2') ? 'bình phương' : 'lập phương');
        return exponentEnd;
      }
      say(out, units[finalKey]);
      let slash = exponentEnd;
      while (slash < chars.length && isSpace(chars[slash])) slash += 1;
      if (slash < chars.length && chars[slash] === '/') {
        let base = slash + 1;
        while (base < chars.length && isSpace(chars[base])) base += 1;
        const endBase = rawEnd(chars, base);
        if (base < endBase && (endBase === chars.length || !isWordChar(chars[endBase]))) {
          const denominator = units[lowercase(chars.slice(base, endBase).join(''))];
          if (denominator !== undefined) {
            say(out, 'trên');
            say(out, denominator);
            return endBase;
          }
        }
      }
      return exponentEnd;
    }
    if (key === 'usd') { say(out, '<en>u s d</en>'); return unitEnd; }
    if (unitStart === last && data().letter_names[key] !== undefined) {
      say(out, data().letter_names[key]);
      return unitEnd;
    }
    return last;
  }

  function rawEnd(chars, i) {
    let end = i;
    while (end < chars.length) {
      const c = chars[end];
      if (isLetter(c)) end += 1;
      else if (c === "'" && end > i && end + 1 < chars.length && isLetter(chars[end + 1])) end += 1;
      else break;
    }
    return end;
  }

  function upperOnly(s) {
    let seen = false;
    for (const c of s) {
      if (!isLetter(c)) continue;
      if (c === lower1(c)) return false;
      seen = true;
    }
    return seen;
  }

  function enContext(s) {
    let lowercaseWords = 0, dictionaryWords = 0;
    const chars = Array.from(s);
    let i = 0;
    while (i < chars.length) {
      const c = chars[i];
      if (c.charCodeAt(0) >= 128 && isLetter(c)) return false;
      if (!/[A-Za-z]/.test(c)) { i += 1; continue; }
      const start = i;
      while (i < chars.length && /[A-Za-z]/.test(chars[i])) i += 1;
      const word = chars.slice(start, i).join('');
      let someLower = false, allLower = true;
      for (const wc of word) {
        if (/[a-z]/.test(wc)) someLower = true; else allLower = false;
      }
      if (someLower) lowercaseWords += 1;
      if (allLower && lookup(word).top) dictionaryWords += 1;
    }
    return lowercaseWords >= 3 || dictionaryWords >= 2;
  }

  function spell(out, word, english) {
    if (english) say(out, '<en>');
    for (const c of word) {
      if (!isLetter(c)) continue;
      say(out, english ? c : (data().letter_names[c] !== undefined ? data().letter_names[c] : c));
    }
    if (english) say(out, '</en>');
  }

  // ── Email / tên miền (normalize_emails của sea-g2p) ──────────────────────
  // "test@example.com" -> "test a còng example chấm com". Chỉ xử lý địa chỉ
  // đầy đủ; chuỗi giống email nhưng thiếu @ hoặc đuôi thì để nguyên.
  const RE_EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
  const RE_EMAIL_SPLIT = /([._\-+])/;

  function expandEmails(text) {
    if (text.indexOf('@') < 0) return text;
    const en = enContext(text);
    const vi = /[^\x00-\x7f]/.test(text);
    const atName = en ? 'at' : 'a còng';
    const dotName = en ? 'dot' : 'chấm';
    const dashName = en ? 'dash' : vi ? 'gạch nối' : 'gạch ngang';
    const readSeg = (s) => {
      const lw = lowercase(s);
      if (vi && (Array.from(lw).length === 1 || !/[aeiouy]/.test(lw))) {
        return Array.from(lw)
          .map((c) => (data().letter_names[c] !== undefined ? data().letter_names[c] : c))
          .join(' ');
      }
      return lw;
    };
    const readPart = (part, isDomain) => {
      const pieces = part.split(RE_EMAIL_SPLIT);
      const res = [];
      for (let k = 0; k < pieces.length; k++) {
        const s = pieces[k];
        if (!s) continue;
        if (s === '.') {
          let next = '';
          for (let j = k + 1; j < pieces.length; j++) {
            if (pieces[j] && '._-+'.indexOf(pieces[j]) < 0) { next = pieces[j]; break; }
          }
          const suffix = isDomain && !en ? data().domain_suffixes[lowercase(next)] : undefined;
          if (suffix !== undefined) {
            // Đuôi tên miền đọc như người Việt nói: "vn" -> "vê nờ".
            res.push(dotName, suffix);
            while (k + 1 < pieces.length && lowercase(pieces[k + 1]) !== lowercase(next)) k += 1;
            k += 1;
          } else res.push(dotName);
        } else if (s === '_') res.push(en ? 'underscore' : 'gạch dưới');
        else if (s === '-') res.push(dashName);
        else if (s === '+') res.push(en ? 'plus' : 'cộng');
        else res.push(readSeg(s));
      }
      return res.join(' ');
    };
    return text.replace(RE_EMAIL, (email) => {
      const parts = email.split('@');
      if (parts.length !== 2) return email;
      return readPart(parts[0], false) + ' ' + atName + ' ' + readPart(parts[1], true);
    });
  }

  // ── Định danh kỹ thuật (nhánh identifier của RE_TECHNICAL) ────────────────
  // "merge_short_chunks" -> "merge gạch dưới short gạch dưới chunks",
  // "v2.1.0-beta" -> "v2 chấm một chấm không gạch nối beta".
  // Ranh giới từ phải hiểu Unicode: \b của JS chỉ tính ASCII nên "phòng" sẽ
  // bị cắt thành "ph" + "òng".
  const RE_TECH_IDENT = /(?<![\p{L}\p{N}_])[a-zA-Z][a-zA-Z0-9]*(?:[._\-][a-zA-Z0-9]+){2,}(?![\p{L}\p{N}_])/gu;
  const RE_TECH_SPLIT = /([./:?&=/_ \-\\#@])/;
  const TECH_SEPS = './:?&=/_ -\\';

  function letterNames(s) {
    return Array.from(s)
      .map((c) => (data().letter_names[c] !== undefined ? data().letter_names[c] : c))
      .join(' ');
  }

  /** Gói các token 1 chữ cái vào <en>…</en> (en_marked của sea-g2p). */
  function enMarked(s) {
    const toks = s.split(/\s+/).filter(Boolean);
    if (!toks.some((t) => Array.from(t).length === 1)) return toks.join(' ');
    const res = [];
    let run = [];
    for (const t of toks) {
      if (Array.from(t).length === 1) run.push(t);
      else {
        if (run.length) { res.push(`<en>${run.join(' ')}</en>`); run = []; }
        res.push(t);
      }
    }
    if (run.length) res.push(`<en>${run.join(' ')}</en>`);
    return res.join(' ');
  }

  /** Một cụm chữ trong định danh: tên chữ cái Việt, hoặc để G2P tra từ điển. */
  function normLetterChunk(t, viCtx, afterDot) {
    const lw = lowercase(t);
    // Câu tiếng Anh: cụm ≤2 ký tự hoặc viết hoa ngắn được đánh vần, phần còn
    // lại đọc như từ (en_chunk của sea-g2p).
    if (!viCtx) {
      const spaced = (Array.from(t).length <= 4 && upperOnly(t)) || Array.from(t).length <= 2
        ? Array.from(lw).join(' ') : lw;
      return enMarked(spaced);
    }
    // Cụm chữ hoa ngắn là viết tắt: "tts" -> "tê tê ét".
    if (t.length >= 2 && t.length <= 4 && upperOnly(t)) return letterNames(lw);
    // Một chữ cái, hoặc cụm chỉ toàn phụ âm ("www", "mn"): đánh vần tiếng Việt.
    if (lw.length === 1 || !/[aeiouy]/.test(lw)) return letterNames(lw);
    // camelCase tự mã hoá ranh giới: nếu mỗi mảnh là một từ có trong từ điển
    // ("CanHoMau" -> "can ho mau") thì dùng trực tiếp.
    if (/[a-z]/.test(t) && /[A-Z]/.test(t)) {
      const pieces = [];
      let cur = '';
      for (const c of t) {
        if (/[A-Z]/.test(c) && cur) { pieces.push(lowercase(cur)); cur = ''; }
        cur += c;
      }
      if (cur) pieces.push(lowercase(cur));
      if (pieces.length > 1 && LEX && pieces.every((p) => LEX.get(p) && LEX.get(p).local)) {
        return pieces.join(' ');
      }
    }
    return lw;
  }

  /** Đọc một chuỗi kỹ thuật (URL, tên miền, đường dẫn, tên tệp) thành chữ. */
  function readTechSegments(rest, enCtx) {
    const viCtx = !enCtx;
    const slashName = enCtx ? 'slash' : viCtx ? 'gạch chéo' : 'gạch';
    const dashName = enCtx ? 'dash' : viCtx ? 'gạch nối' : 'gạch ngang';
    const dotName = enCtx ? 'dot' : 'chấm';
    const usName = enCtx ? 'underscore' : 'gạch dưới';
    const pieces = rest.split(RE_TECH_SPLIT);
    const res = [];
    let afterDot = false;
    for (let k = 0; k < pieces.length; k++) {
      const s = pieces[k];
      if (!s) continue;
      let nextAfterDot = false;
      if (s === '.') {
        let next = '';
        for (let j = k + 1; j < pieces.length; j++) {
          if (pieces[j] && TECH_SEPS.indexOf(pieces[j]) < 0) { next = pieces[j]; break; }
        }
        const suffix = !enCtx && next ? data().domain_suffixes[lowercase(next)] : undefined;
        if (suffix !== undefined) {
          res.push(dotName, suffix);
          while (k + 1 < pieces.length && lowercase(pieces[k + 1]) !== lowercase(next)) k += 1;
          k += 1;
        } else { res.push(dotName); nextAfterDot = true; }
      } else if (s === '/' || s === '\\') res.push(slashName);
      else if (s === '-') res.push(dashName);
      else if (s === '_') res.push(usName);
      else if (s === ':') res.push(enCtx ? 'colon' : 'hai chấm');
      else if (s === '?') res.push(enCtx ? 'question mark' : 'hỏi chấm');
      else if (s === '&') res.push(enCtx ? 'and' : 'và');
      else if (s === '=') res.push(enCtx ? 'equals' : 'bằng');
      else if (s === '#') res.push(enCtx ? 'hash' : 'thăng');
      else if (s === '@') res.push(enCtx ? 'at' : 'a còng');
      else if (Array.from(s).some((c) => /[^\x00-\x7f]/.test(c) && isLetter(c))) res.push(lowercase(s));
      else if (!enCtx && data().domain_suffixes[lowercase(s)] !== undefined) {
        res.push(data().domain_suffixes[lowercase(s)]);
      } else if (/^[a-zA-Z0-9]+$/.test(s)) {
        const subs = s.match(/[a-zA-Z]+|\d+/g) || [s];
        for (const t of subs) {
          if (/^\d+$/.test(t)) res.push(Array.from(t).map((d) => DIGITS[+d]).join(' '));
          else res.push(normLetterChunk(t, viCtx, afterDot));
        }
      } else {
        for (const c of lowercase(s)) {
          if (isDigit(c)) res.push(DIGITS[+c]);
          else if (isLetter(c)) res.push(data().letter_names[c] !== undefined ? data().letter_names[c] : c);
          else res.push(c);
        }
      }
      afterDot = nextAfterDot;
    }
    return res.join(' ');
  }

  // Tên miền của RE_TECHNICAL: phần đuôi được liệt kê tường minh bên sea-g2p.
  const DOMAIN_TLDS = 'com|vn|net|org|gov|edu|io|biz|info|dev|shop|app|tech|studio|online|store|ai|ly|me|gle|cc|co|tv|xyz|site|link|page|blog|news|pro';
  const FILE_TLDS = 'txt|log|tar|gz|zip|sh|py|js|cpp|h|json|xml|yaml|yml|md|csv|pdf|docx|xlsx|exe|dll|so|config';
  const URL_TAIL = "[\\p{L}0-9.\\-_~:/?#[\\]@!$&'()*+,;=]*";
  const RE_TECH_URL = new RegExp(
    "(?<![\\p{L}\\p{N}_])(?:https?|ftp)://[\\p{L}0-9.\\-_~:/?#[\\]@!$&'()*+,;=]+(?![\\p{L}\\p{N}_])", 'giu');
  const RE_TECH_WWW = new RegExp(
    `(?<![\\p{L}\\p{N}_])www\\.[\\p{L}0-9.\\-_~:/?#[\\]@!$&'()*+,;=]+(?![\\p{L}\\p{N}_])`, 'giu');
  const RE_TECH_DOMAIN = new RegExp(
    `(?<![\\p{L}\\p{N}_.\\-])[A-Za-z0-9.\\-]+\\.(?:${DOMAIN_TLDS})(?:[/?#]${URL_TAIL})?(?![\\p{L}\\p{N}_])`, 'gu');
  const RE_TECH_FILE = new RegExp(
    `(?<![\\p{L}\\p{N}_.\\-])[A-Za-z0-9._\\-]+\\.(?:${FILE_TLDS})(?![\\p{L}\\p{N}_])`, 'gu');
  // Đường dẫn Unix: "/usr/local/bin" (RE_TECHNICAL có nhánh bắt đầu bằng "/").
  const RE_TECH_PATH = /(?<![<\p{L}\p{N}_\\])\/[a-zA-Z0-9._\-/]{2,}(?![\p{L}\p{N}_])/gu;

  function expandTechnical(text, enCtx) {
    if (!/[._\-\/:]/.test(text)) return text;
    const read = (m) => readTechSegments(m, enCtx);
    const slashName = enCtx ? 'slash' : 'gạch chéo';
    // Thứ tự đúng như alternation của RE_TECHNICAL: URL, www, tên miền, đường
    // dẫn, tên tệp, rồi định danh. Trong câu tiếng Anh (en_ctx) để nguyên để
    // G2P đọc.
    if (!enCtx) {
      text = text.replace(RE_TECH_URL, (m) => {
        const at = m.toLowerCase().indexOf('://');
        return `${letterNames(m.slice(0, at).toLowerCase())} hai chấm gạch chéo gạch chéo ${read(m.slice(at + 3))}`;
      });
      text = text.replace(RE_TECH_WWW, read);
    }
    text = text.replace(RE_TECH_DOMAIN, read);
    text = text.replace(RE_TECH_PATH, (m) => `${slashName} ${read(m.slice(1))}`);
    text = text.replace(RE_TECH_FILE, read);
    return text.replace(RE_TECH_IDENT, (orig) => {
      // Cụm gạch nối toàn chữ Latin có chữ thường là cụm từ tiếng Anh
      // ("text-to-speech"): thành dấu cách để G2P đọc như từ thường.
      if (orig.indexOf('-') >= 0 && /^[A-Za-z-]+$/.test(orig) && /[a-z]/.test(orig)) {
        return orig.replace(/-/g, ' ');
      }
      return read(orig);
    });
  }

  // ── Số còn lại (stage_units + stage_decimals của sea-g2p) ─────────────────

  const digitsToWords = (s) => Array.from(s).map((d) => DIGITS[+d]).join(' ');

  // Dãy ≥7 chữ số đứng riêng (mã đơn, số tài khoản, số điện thoại dính liền)
  // đọc từng chữ số (RE_LONG_NUM); rồi "1.234.567" -> "1234567" — dấu chấm
  // giữa các nhóm đúng 3 chữ số là phân cách nghìn, không phải số thập phân
  // (RE_STRIP_DOT_SEP). "0912.345.678" -> "0912345678" -> từng chữ số.
  function expandNumericRuns(text) {
    if (!/\d/.test(text)) return text;
    text = text.replace(/(?<!\d)(?<!\d[,.])([-–—]?)(\d{7,})(?!\d)(?![.,]\d)/g,
      (m, sign, digits) => ` ${(sign ? 'âm ' : '')}${digitsToWords(digits)} `);
    return text.replace(/(?<![\d.])\d+(?:\.\d{3})+(?![\d.])/g, (m) => m.replace(/\./g, ''));
  }

  // ── Normalizer ───────────────────────────────────────────────────────────
  function addPunct(out, p) {
    if (out.length && isPunct(out[out.length - 1])) {
      if (punctRank(p) > punctRank(out[out.length - 1])) out[out.length - 1] = p;
    } else out.push(p);
  }

  function hasContent(s) {
    for (const c of s) if (isLetter(c) || isDigit(c)) return true;
    return false;
  }

  /** Chốt câu: hạ '.' giữa câu thành ',', câu < 5 từ ép dấu cuối về '.'. */
  function settle(out) {
    if (!out.length) return out;
    const chars = out.slice();
    let words = 0, segment = 0, start = 0;
    let last = chars.length;
    while (last > 0 && ' ,.!?;:'.indexOf(chars[last - 1]) >= 0) last -= 1;
    for (let i = 0; i < chars.length; i++) {
      const c = chars[i];
      if (c === ' ' || i + 1 === chars.length) {
        const end = i + (c !== ' ' ? 1 : 0);
        if (hasContent(chars.slice(start, end).join(''))) { words += 1; segment += 1; }
        if (end > start && chars[end - 1] === '.') {
          if (segment > 0 && segment <= 2 && end < last) chars[end - 1] = ',';
          segment = 0;
        }
        start = i + 1;
      }
    }
    if (words < 5) return chars.slice(0, last).concat('.');
    const tail = chars[chars.length - 1];
    if (!isPunct(tail)) chars.push('.');
    return chars;
  }

  function normalize(raw, terminal) {
    const src = String(raw);
    const caps = upperOnly(src);
    const enCtx = enContext(src);
    const expanded = expandNumericRuns(expandTechnical(expandEmails(src), enCtx));
    const chars = Array.from(expanded);
    const out = [];
    let prev = '';
    let closeBracket = -1;
    let i = 0;
    while (i < chars.length) {
      const c = chars[i];
      // <en>…</en> giữ nguyên (lowercase)
      if (c === '<' && chars.slice(i, i + 4).join('').toLowerCase() === '<en>') {
        const end = findCloseEn(chars, i + 4);
        if (end >= 0) {
          say(out, lowercase(chars.slice(i, end + 5).join('')));
          i = end + 5;
          continue;
        }
      }
      const currency = data().currency_symbols[c];
      if (currency !== undefined) {
        let amount = i + 1;
        while (amount < chars.length && isSpace(chars[amount])) amount += 1;
        if (amount < chars.length && isDigit(chars[amount])) {
          readNumber.isDate = false;
          i = readNumber(out, chars, amount, currency);
          prev = '';
          continue;
        }
      }
      if (isDigit(c) || ((c === '-' || c === '+') && i + 1 < chars.length && isDigit(chars[i + 1]))) {
        readNumber.isDate = prev === 'ngày';
        i = readNumber(out, chars, i, null);
        prev = '';
        continue;
      }
      if (isLetter(c)) {
        let end = rawEnd(chars, i);
        // Đơn vị đứng một mình (RE_STANDALONE_UNIT): "VND" -> "việt nam đồng",
        // "mmHg" -> "mi li mét thuỷ ngân". Số + đơn vị dính liền đã bị
        // readNumber xử lý trước đó nên chỗ này chỉ còn đơn vị rời.
        const unitReading = data().standalone_units[lowercase(chars.slice(i, end).join(''))];
        if (unitReading !== undefined) {
          say(out, unitReading);
          i = end;
          prev = '';
          continue;
        }
        // camelCase tự mã hoá ranh giới âm tiết: Python tách ở chỗ chữ thường
        // gặp chữ hoa trước mọi bước khác ("iPhone" -> "i phone",
        // "MacBook" -> "mac book", "YouTube" -> "you tube").
        for (let k = i; k + 1 < end; k++) {
          if (/[a-z]/.test(chars[k]) && /[A-Z]/.test(chars[k + 1])) { end = k + 1; break; }
        }
        let abbrevEnd = end;
        if (!enCtx) {
          while (abbrevEnd < chars.length && abbrevEnd - i < 16) {
            const b = chars[abbrevEnd];
            if (!isWordChar(b) && b !== '.' && b !== '-') break;
            abbrevEnd += 1;
          }
        }
        const rawWord = chars.slice(i, end).join('');
        const word = lowercase(rawWord);
        let expanded = false;
        while (!enCtx && abbrevEnd >= end) {
          if (abbrevEnd === chars.length || !isWordChar(chars[abbrevEnd])) {
            const expansion = data().abbreviations[chars.slice(i, abbrevEnd).join('')];
            if (expansion !== undefined && (!caps || expansion.indexOf('<en>') !== 0)) {
              say(out, expansion);
              i = abbrevEnd;
              expanded = true;
              break;
            }
          }
          if (abbrevEnd === end) break;
          abbrevEnd -= 1;
        }
        if (expanded) { prev = ''; continue; }
        i = end;
        const dot = i < chars.length && chars[i] === '.';
        const letterName = data().letter_names[word];
        if (!enCtx && word.length === 1 && letterName !== undefined) {
          say(out, letterName);
          if (dot && isUpper(c) && hasContent(chars.slice(i + 1).join(''))) i += 1;
        } else if (!caps && rawWord.length >= 2 && upperOnly(rawWord)) {
          // Viết tắt — đúng thứ tự VI_ABBREV của sea-g2p:
          // Expand/Fixed (đã xử lý ở trên) > WordEn (đọc như từ tiếng Anh) >
          // LettersEn (đánh vần tiếng Anh) > LettersNative (đánh vần tiếng
          // Việt, cũng là mặc định cho mọi viết tắt không có trong bảng).
          const wordLike = data().word_like_acronyms[rawWord];
          const spelling = data().initialisms[rawWord];
          if (wordLike !== undefined) say(out, wordLike);
          else if (spelling !== undefined) {
            if (!enCtx || spelling.indexOf('<en>') === 0) say(out, spelling);
            else spell(out, word, true);
          } else spell(out, word, enCtx);
        } else say(out, word);
        prev = word;
        continue;
      }
      if (c === '(' || c === '[' || c === '{') {
        if (closeBracket < 0) {
          let end = -1;
          for (let k = i + 1; k < chars.length; k++) {
            if (chars[k] === ')' || chars[k] === ']' || chars[k] === '}') { end = k; break; }
          }
          if (end >= 0) {
            closeBracket = end;
            addPunct(out, ',');
          }
        }
      } else if (closeBracket === i) {
        closeBracket = -1;
        addPunct(out, ',');
      } else if (isPunct(c) || c === ';' || c === ':') {
        addPunct(out, (c === ';' || c === ':') ? ',' : c);
      } else {
        const cp = c.codePointAt(0);
        const spoken = cp === 0x25 ? 'phần trăm' : c === '$' ? 'đô la' : c === '€' ? 'ê rô'
          : c === '£' ? 'bảng' : c === '¥' ? 'yên' : c === '₩' ? 'won'
            : c === '+' ? 'cộng' : c === '&' ? 'và' : c === '/' ? 'trên'
              : c === '×' ? 'nhân' : c === '÷' ? 'chia' : c === '=' ? 'bằng'
                : c === '@' ? (enCtx ? 'at' : 'a còng') : '';
        say(out, spoken);
      }
      i += 1;
    }
    let text = out.join('');
    text = text.replace(/^[ ,]+/, '').replace(/[ ,]+$/, '');
    return terminal ? settle(Array.from(text)).join('') : text;
  }

  // ── Cue cảm xúc + phonemize một khối ─────────────────────────────────────
  const CUE_NAMES = {
    chuckle: '<|emotion_1|>', 'cười': '<|emotion_1|>', cuoi: '<|emotion_1|>',
    sigh: '<|emotion_2|>', 'thở dài': '<|emotion_2|>', 'tho dai': '<|emotion_2|>',
    'clear throat': '<|emotion_3|>', 'hắng giọng': '<|emotion_3|>', 'hang giong': '<|emotion_3|>',
  };
  const EMOTION_PREFIX = '<|emotion_';
  // Dấu câu dính liền token/phones trước đó, không có dấu cách
  // (_ATTACHING_PUNCT bên Python, khớp spacing dữ liệu train).
  const ATTACHING_PUNCT = '.,!?;:…)]}"\'’”';

  /** `[cười]`/`<|emotion_1|>` → token `<|emotion_k|>`, tag lạ → null. */
  function emotionTagToken(tag) {
    const t = tag.trim();
    if (t.indexOf('<|') === 0) return t;
    const inner = lowercase(Array.from(t).slice(1, -1).join('').trim());
    return CUE_NAMES[inner] || null;
  }

  function fragment(text, terminal) {
    return g2pPhonemize(normalize(canonicalize(text), terminal));
  }

  function cueAt(chars, i, bracketEnd) {
    if (chars[i] === '[') {
      if (bracketEnd < 0) return null;
      if (bracketEnd === i + 1) return null;
      const name = chars.slice(i + 1, bracketEnd).join('').replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
      const phone = Array.from(name).length <= 24 ? (CUE_NAMES[lowercase(name)] || null) : null;
      return { end: bracketEnd + 1, phone };
    }
    const rest = chars.slice(i, i + EMOTION_PREFIX.length).join('');
    if (rest !== EMOTION_PREFIX) return null;
    let end = i + EMOTION_PREFIX.length;
    const numberStart = end;
    while (end < chars.length && isDigit(chars[end])) end += 1;
    if (end === numberStart || chars.slice(end, end + 2).join('') !== '|>') return null;
    return { end: end + 2, phone: chars.slice(i, end + 2).join('') };
  }

  /** Văn bản (đã hoặc chưa chuẩn hoá) → chuỗi phoneme, giữ cue cảm xúc. */
  function phonemize(text) {
    if (!LEX) throw new Error('G2P chưa init (thiếu g2p_lexicon.tsv)');
    const raw = String(text || '');
    if (raw.indexOf('[') < 0 && raw.indexOf(EMOTION_PREFIX) < 0) return fragment(raw, true);
    const chars = Array.from(raw);
    const out = [];
    let start = 0;
    let i = 0;
    let bracketEnd = chars.indexOf(']');
    while (i < chars.length) {
      if (chars[i] === '[' && bracketEnd >= 0 && bracketEnd < i) bracketEnd = chars.indexOf(']', i + 1);
      const cue = cueAt(chars, i, bracketEnd);
      if (cue) {
        joinPhones(out, fragment(chars.slice(start, i).join(''), false));
        joinPhones(out, cue.phone !== null ? cue.phone : fragment(chars.slice(i, cue.end).join(''), false));
        start = cue.end;
        i = start;
      } else i += 1;
    }
    joinPhones(out, fragment(chars.slice(start).join(''), false));
    return settle(out).join('');
  }

  function joinPhones(out, phones) {
    if (!phones) return;
    if (ATTACHING_PUNCT.indexOf(phones[0]) >= 0) for (const ch of phones) out.push(ch);
    else say(out, phones);
  }

  // ── Chia chunk theo câu (normalize_to_chunks_v3_with_gaps) ────────────────
  // Port của core_utils.split_into_sentences / pack_sentences_into_chunks /
  // _split_long_part và phonemize_text._normalized_sentences_by_para.

  const OPEN_TO_CLOSE = {
    '(': ')', '[': ']', '{': '}',
    '“': '”', '‘': '’', '«': '»', '‹': '›', '「': '」', '『': '』',
  };
  const OPENERS = new Set(Object.keys(OPEN_TO_CLOSE));
  const CLOSERS = new Set(Object.values(OPEN_TO_CLOSE));
  const SENT_END = '.!?…';
  const TRAILING_CLOSE = new Set([...CLOSERS, '"', "'", '’', '”']);

  /** Quét câu một lượt: chỉ cắt ở .!?… NGOÀI ngoặc/trích dẫn. */
  function scanSentences(text, quoteAware) {
    const chars = Array.from(text);
    const n = chars.length;
    const sentences = [];
    let start = 0, i = 0, depth = 0, inQuote = false;
    while (i < n) {
      const ch = chars[i];
      if (quoteAware && ch === '"') inQuote = !inQuote;
      else if (quoteAware && OPENERS.has(ch)) depth += 1;
      else if (quoteAware && CLOSERS.has(ch)) { if (depth) depth -= 1; }
      else if (SENT_END.indexOf(ch) >= 0 && depth === 0 && !inQuote) {
        let j = i + 1;
        while (j < n && SENT_END.indexOf(chars[j]) >= 0) j += 1;   // nuốt "?!", "..."
        while (j < n && TRAILING_CLOSE.has(chars[j])) j += 1;      // nuốt dấu đóng bám sau
        // Chỉ là ranh giới câu khi theo sau là khoảng trắng hoặc hết văn bản,
        // nhờ vậy "3.5 triệu" / "8.30 sáng" không bị cắt.
        if (j >= n || /\s/.test(chars[j])) {
          sentences.push(chars.slice(start, j).join(''));
          start = i = j;
          continue;
        }
        i = j;
        continue;
      }
      i += 1;
    }
    if (start < n) sentences.push(chars.slice(start).join(''));
    return { sentences: sentences.map((s) => s.trim()).filter(Boolean), balanced: depth === 0 && !inQuote };
  }

  /** Tách câu trên text THÔ; ngoặc lệch thì quét lại bỏ qua ngoặc. */
  function splitIntoSentences(text) {
    if (!text) return [];
    const first = scanSentences(text, true);
    if (first.balanced) return first.sentences;
    return scanSentences(text, false).sentences;
  }

  const RE_TOKEN_KEEP_EN = /<en>.*?<\/en>|\S+/gis;
  const tokenizeKeepEn = (s) => s.match(RE_TOKEN_KEEP_EN) || [];

  const CONN_STRIP = "\"'“”‘’()[]«»…";
  const NUMBER_WORDS = new Set(
    'không một mốt hai ba bốn tư năm lăm sáu bảy tám chín mười mươi trăm nghìn ngàn triệu tỷ tỉ linh lẻ phẩy chấm'.split(' ')
  );
  const CONN_WORDS = new Set('và nhưng hoặc song rồi nên vì nếu khi để do bởi'.split(' '));
  const CONN_PAIRS = new Set([
    'sau khi', 'trước khi', 'trong khi', 'mỗi khi', 'đến khi', 'tới khi',
    'cho nên', 'cho đến', 'bởi vì', 'nếu như', 'tuy nhiên', 'thế nhưng',
    'vì vậy', 'vì thế', 'do đó', 'sau đó',
  ]);
  const pairKey = (a, b) => a + ' ' + b;

  function connKey(token) {
    const chars = Array.from(token);
    let a = 0, b = chars.length;
    while (a < b && CONN_STRIP.indexOf(chars[a]) >= 0) a += 1;
    while (b > a && CONN_STRIP.indexOf(chars[b - 1]) >= 0) b -= 1;
    return lowercase(chars.slice(a, b).join(''));
  }

  const isNumberWord = (t) => { const k = connKey(t); return NUMBER_WORDS.has(k) || /^[0-9]+$/.test(k); };
  const wordSpan = (words, start, end) =>
    end <= start ? 0 : words.slice(start, end).join(' ').length;

  /** Chọn `end` để words[start:end] <= maxChars và gần `target` nhất. */
  function balancedCut(words, start, target, maxChars, minLeft) {
    let bestNat = null, bestPlain = null;
    let endCap = start + 1;
    for (let j = start + 1; j < words.length; j++) {
      const left = wordSpan(words, start, j);
      if (left > maxChars) break;
      endCap = j;
      const key = connKey(words[j]), prev = connKey(words[j - 1]);
      const nxt = j + 1 < words.length ? connKey(words[j + 1]) : '';
      const d = Math.abs(left - target);
      const insidePair = CONN_PAIRS.has(pairKey(prev, key));
      const natural = (CONN_WORDS.has(key) || CONN_PAIRS.has(pairKey(key, nxt))) && !CONN_WORDS.has(prev);
      if (natural && !insidePair && left >= minLeft && (bestNat === null || d < bestNat[0])) bestNat = [d, j];
      const plainOk = !insidePair && !(isNumberWord(words[j - 1]) && isNumberWord(words[j]));
      if (plainOk && (bestPlain === null || d < bestPlain[0])) bestPlain = [d, j];
    }
    if (bestNat) return bestNat[1];
    if (bestPlain) return bestPlain[1];
    let end = endCap;
    while (end > start + 1 && CONN_PAIRS.has(pairKey(connKey(words[end - 1]), connKey(words[end])))) end -= 1;
    return end;
  }

  /** Cắt một mảnh dài quá maxChars thành các mảnh <= maxChars theo TỪ, chia đều. */
  function splitLongPart(part, maxChars) {
    const words = tokenizeKeepEn(part);
    const minLeft = Math.floor(maxChars / 3);
    const pieces = [];
    let start = 0;
    while (start < words.length) {
      const rest = wordSpan(words, start, words.length);
      if (rest <= maxChars) { pieces.push(words.slice(start).join(' ')); break; }
      let full = start + 1;
      while (full < words.length && wordSpan(words, start, full + 1) <= maxChars) full += 1;
      if (tailFits(wordSpan(words, start, full), wordSpan(words, full, words.length), maxChars)) {
        pieces.push(words.slice(start).join(' '));
        break;
      }
      const nPieces = Math.ceil(rest / maxChars);
      const end = balancedCut(words, start, rest / nPieces, maxChars, minLeft);
      pieces.push(words.slice(start, end).join(' '));
      start = end;
    }
    return pieces;
  }

  const tailSlack = (maxChars) => Math.min(15, maxChars >> 3);

  /** `addLen` ký tự nối thêm (cách 1 dấu cách) có vừa không (trần TƯƠNG ĐỐI). */
  function tailFits(curLen, addLen, maxChars) {
    const total = curLen ? curLen + 1 + addLen : addLen;
    const slack = tailSlack(maxChars);
    return total <= maxChars || (addLen <= slack && total <= maxChars + slack);
  }

  /** Đóng gói các CÂU đã normalize thành chunk ~<= maxChars (greedy). */
  function packSentences(sentences, maxChars) {
    const finalChunks = [];
    let buffer = '';
    const flush = () => { if (buffer) { finalChunks.push(buffer); buffer = ''; } };
    for (const rawSentence of sentences) {
      const sentence = rawSentence.trim();
      if (!sentence) continue;
      if (sentence.length > maxChars) {
        flush();
        const subParts = sentence.split(/(?<=[,;:\-–—])\s+/);
        for (const raw of subParts) {
          const part = raw.trim();
          if (!part) continue;
          if (tailFits(buffer.length, part.length, maxChars)) buffer = buffer ? buffer + ' ' + part : part;
          else {
            if (buffer) finalChunks.push(buffer);
            buffer = part;
            if (buffer.length > maxChars) {
              const pieces = splitLongPart(buffer, maxChars);
              if (pieces.length > 1) finalChunks.push(...pieces.slice(0, -1));
              buffer = pieces.length ? pieces[pieces.length - 1] : '';
            }
          }
        }
      } else if (buffer && !tailFits(buffer.length, sentence.length, maxChars)) {
        finalChunks.push(buffer);
        buffer = sentence;
      } else buffer = buffer ? buffer + ' ' + sentence : sentence;
    }
    flush();
    return finalChunks;
  }

  /** Chốt dấu câu cuối chunk = punc_norm của sea-g2p (punc.rs). */
  const RE_SENTENCE_DOT = /\.(\s+|$)/g;
  const countWords = (text) =>
    text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

  /** Dấu '.' của mảnh rất ngắn (<3 từ) giữa câu đổi thành ',' ("ba." -> "ba,"). */
  function softenShortSegments(text) {
    let result = '', last = 0;
    RE_SENTENCE_DOT.lastIndex = 0;
    let m;
    while ((m = RE_SENTENCE_DOT.exec(text)) !== null) {
      const segment = text.slice(last, m.index);
      const ws = text.slice(m.index + 1, m.index + m[0].length);
      const hasMore = /[\p{L}\p{N}]/u.test(text.slice(m.index + m[0].length));
      const wc = countWords(segment);
      result += segment + (hasMore && wc >= 1 && wc <= 2 ? ',' : '.') + ws;
      last = m.index + m[0].length;
    }
    return result + text.slice(last);
  }

  function puncNorm(chunk) {
    let t = String(chunk).replace(/\s+$/, '');
    if (!t) return t;
    // Bước 1: dịu dấu '.' đột ngột của mảnh rất ngắn ở đầu/giữa chuỗi.
    t = softenShortSegments(t).replace(/\s+$/, '');
    // Bước 2: chốt dấu kết thúc của cả chuỗi.
    if (countWords(t) <= 4) {
      const stripped = t.replace(/[\s,.!?;:…‥․]+$/, '');
      return stripped ? stripped + '.' : '.';
    }
    return /[,.!?]$/.test(t) ? t : t + '.';
  }

  const effectiveLen = (chunk) => chunk.replace(/<\|emotion_\d+\|>/g, '').trim().length;

  function mergeShort(chunks, gaps, minChars) {
    while (chunks.length > 1) {
      let pick = -1;
      for (let i = 0; i < chunks.length; i++) {
        if (effectiveLen(chunks[i]) < minChars && (pick < 0 || effectiveLen(chunks[i]) < effectiveLen(chunks[pick]))) pick = i;
      }
      if (pick < 0) break;
      const sides = [];
      if (pick < chunks.length - 1) sides.push([[(gaps[pick] !== 'para'), -chunks[pick + 1].length], 'R']);
      if (pick > 0) sides.push([[(gaps[pick - 1] !== 'para'), -chunks[pick - 1].length], 'L']);
      sides.sort((a, b) => (b[0][0] - a[0][0]) || (b[0][1] - a[0][1]));
      if (sides[0][1] === 'R') {
        chunks[pick] = chunks[pick] + ' ' + chunks.splice(pick + 1, 1)[0];
        gaps.splice(pick, 1);
      } else {
        chunks[pick - 1] = chunks[pick - 1] + ' ' + chunks.splice(pick, 1)[0];
        gaps.splice(pick - 1, 1);
      }
    }
    return { chunks, gaps };
  }

  const RE_EMOTION_SPLIT = /(\[[^\]]+\]|<\|emotion_\d+\|>)/;

  /** Normalize một câu, giữ cue cảm xúc thành <|emotion_k|> (không ép punc_norm). */
  function normalizeSentenceKeepCues(sentence) {
    if (sentence.indexOf('[') < 0 && sentence.indexOf(EMOTION_PREFIX) < 0) {
      return normalize(canonicalize(sentence), false);
    }
    const parts = Array.from(canonicalize(sentence).split(RE_EMOTION_SPLIT));
    const out = [];
    parts.forEach((part, i) => {
      if (i % 2 === 1) {
        const tok = emotionTagToken(part);
        out.push(tok !== null ? tok : part);
      } else if (part.trim()) {
        out.push(normalize(part, false));
      }
    });
    return out.filter(Boolean).join(' ');
  }

  /**
   * Văn bản thô → {chunks, gaps} như normalize_to_chunks_v3_with_gaps.
   * gaps[i] ∈ para|sentence|minor là ranh giới giữa chunks[i] và chunks[i+1].
   */
  function chunk(text, { maxChars = 140, minChars = 20 } = {}) {
    const raw = String(text || '');
    if (!raw.trim()) return { chunks: [], gaps: [] };
    const paragraphs = raw.split(/[\r\n]+/).filter((p) => p.trim());
    const keepCues = raw.indexOf('[') >= 0 || raw.indexOf(EMOTION_PREFIX) >= 0;
    const chunks = [], gaps = [];
    for (const para of paragraphs) {
      const sentences = splitIntoSentences(para);
      if (!sentences.length) continue;
      const normed = sentences
        .map((s) => (keepCues ? normalizeSentenceKeepCues(s) : normalize(canonicalize(s), false)))
        .map((s) => s.replace(/\s+/g, ' ').trim())
        .filter(Boolean);
      const packed = packSentences(normed, maxChars);
      if (!packed.length) continue;
      if (chunks.length) gaps.push('para');
      packed.forEach((piece, j) => {
        if (j > 0) gaps.push('sentence');
        chunks.push(piece);
      });
    }
    const normed = chunks.map(puncNorm);
    const classified = gaps.map((g, i) => {
      if (g === 'para') return 'para';
      const c = normed[i].replace(/[ \t]+$/, '');
      return c && '.!?'.indexOf(c[c.length - 1]) >= 0 ? 'sentence' : 'minor';
    });
    return mergeShort(normed, classified, minChars);
  }

  // ── API ──────────────────────────────────────────────────────────────────
  const NanoG2P = {
    get ready() { return LEX !== null; },

    /** Nạp từ điển IPA (nội dung engine/g2p_lexicon.tsv). */
    init(tsv) {
      const map = new Map();
      for (const line of String(tsv).split('\n')) {
        if (!line) continue;
        const parts = line.split('\t');
        if (parts.length < 4) continue;
        map.set(parts[0], { local: parts[1], english: parts[2], top: parts[3] === '1' });
      }
      LEX = map;
      return map.size;
    },

    canonicalize,
    normalize,
    phonemize,
    chunk,
    lookup,

    /** Phoneme → ids [bos … eos]; ký tự ngoài vocab bị bỏ (như bản Python). */
    toIds(phones, cfg) {
      let s = phones;
      for (const [tag, ch] of Object.entries(cfg.emotion_tags || {})) s = s.split(tag).join(ch);
      const ids = [cfg.bos_id];
      for (const ch of s) {
        const id = cfg.vocab[ch];
        if (id !== undefined) ids.push(id);
      }
      ids.push(cfg.eos_id);
      return ids;
    },
  };

  global.NanoG2P = NanoG2P;
})(typeof self !== 'undefined' ? self : globalThis);
