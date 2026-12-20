// Статистика эфиров: зрители, новые фолловеры, отписки, сабы, битсы, рейды, клипы, чат.
// Эфир определяется по Twitch (идёт/не идёт); если панель перезапустили посреди
// эфира, она продолжит ту же запись. Отписки Twitch не присылает — панель раз в
// полчаса сравнивает список фолловеров с прошлым и так находит тех, кто ушёл.
import fs from 'node:fs';
import path from 'node:path';

const MAX_SESSIONS = 100;
const MAX_UNFOLLOWS = 1000;
const MAX_SAMPLES = 24 * 60;
const FOLLOWERS_EVERY = 30 * 60_000;
const FOLLOWERS_LIMIT = 50_000;

const readJson = (file, def) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return def; }
};

export class Stats {
  constructor({ dir, twitch, onChange, now = () => Date.now() }) {
    this.twitch = twitch;
    this.onChange = onChange || (() => {});
    this.now = now;
    this.files = {
      sessions: path.join(dir, 'streams.json'),
      followers: path.join(dir, 'followers.json'),
      unfollows: path.join(dir, 'unfollows.json'),
    };
    this.sessions = readJson(this.files.sessions, []).filter((s) => s && s.id);
    this.unfollows = readJson(this.files.unfollows, []);
    this.check = { at: null, total: null, running: false, error: '' };
    const snap = readJson(this.files.followers, null);
    if (snap) this.check = { ...this.check, at: snap.at, total: Object.keys(snap.users || {}).length };
    this.saveTimer = null;
    this.changeTimer = null;
    this.ch = null;
    this.sampleTimer = setInterval(() => { this.#syncLive(); this.#sample(); }, 60_000);
    this.followersTimer = setInterval(() => this.checkFollowers().catch(() => {}), FOLLOWERS_EVERY);
    this.firstCheck = setTimeout(() => this.checkFollowers().catch(() => {}), 60_000);
    for (const t of [this.sampleTimer, this.followersTimer, this.firstCheck]) t.unref?.();

    twitch.on('state', () => this.#syncLive());
    twitch.on('event', (ev) => this.onEvent(ev));
    twitch.on('chat', (m) => this.onChat(m));
  }

  stop() {
    clearInterval(this.sampleTimer);
    clearInterval(this.followersTimer);
    clearTimeout(this.firstCheck);
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.#writeNow(); }
  }

  get current() {
    const s = this.sessions[this.sessions.length - 1];
    return s && !s.endedAt ? s : null;
  }

  // ---------- Начало и конец эфира ----------

  #syncLive() {
    const st = this.twitch.stream;
    if (!this.twitch.user || !st) return;
    const cur = this.current;
    if (st.live && st.startedAt) {
      if (cur && cur.startedAt === st.startedAt) return;
      if (cur) this.#close(cur, cur.lastSeenAt || this.now());
      const known = this.sessions.find((s) => s.startedAt === st.startedAt);
      if (known) { delete known.endedAt; this.#changed(); return; } // панель перезапустили посреди эфира
      this.#open(st);
    } else if (!st.live && cur) {
      this.#close(cur, this.now());
    }
  }

  #open(st) {
    const ch = this.twitch.channel || {};
    const s = {
      id: String(Date.parse(st.startedAt) || this.now()),
      startedAt: st.startedAt,
      endedAt: null,
      lastSeenAt: this.now(),
      title: ch.title || '',
      game: ch.gameName || '',
      peak: st.viewers || 0,
      viewerSum: 0,
      viewerCount: 0,
      samples: [],
      followersStart: null,
      followersEnd: null,
      follows: [],
      unfollows: [],
      subs: [],
      bits: 0,
      cheers: [],
      raids: [],
      clips: [],
      chatMessages: 0,
      chatters: {},
    };
    this.sessions.push(s);
    while (this.sessions.length > MAX_SESSIONS) this.sessions.shift();
    this.#sample();
    this.twitch.action('followersTotal', {}).then((n) => { s.followersStart = n; this.#changed(); }).catch(() => {});
    this.#changed();
  }

  async #close(s, at) {
    s.endedAt = at;
    this.#changed();
    try { s.followersEnd = await this.twitch.action('followersTotal', {}); } catch { /* нет доступа */ }
    await this.refreshClips(s.id).catch(() => {});
    this.checkFollowers().catch(() => {});
    this.#changed();
  }

  #sample() {
    const s = this.current;
    const st = this.twitch.stream;
    if (!s || !st?.live) return;
    const v = st.viewers || 0;
    s.lastSeenAt = this.now();
    s.peak = Math.max(s.peak || 0, v);
    s.viewerSum += v;
    s.viewerCount += 1;
    s.samples.push([this.now(), v]);
    if (s.samples.length > MAX_SAMPLES) s.samples.shift();
    if (this.ch !== this.twitch.channel?.gameName && this.twitch.channel?.gameName) {
      // игра сменилась посреди эфира — запоминаем все
      const games = new Set(String(s.game || '').split(' → ').filter(Boolean));
      if (!games.has(this.twitch.channel.gameName)) s.game = [...games, this.twitch.channel.gameName].join(' → ');
      this.ch = this.twitch.channel.gameName;
    }
    this.#changed();
  }

  // ---------- События ----------

  onEvent(ev) {
    const s = this.current;
    if (!s) return;
    const who = { name: ev.user, login: ev.login || '', at: ev.at || this.now() };
    switch (ev.kind) {
      case 'follow': s.follows.push(who); break;
      case 'sub': s.subs.push({ ...who, kind: 'sub', tier: ev.tier }); break;
      case 'resub': s.subs.push({ ...who, kind: 'resub', tier: ev.tier, months: ev.amount }); break;
      case 'gift': s.subs.push({ ...who, kind: 'gift', tier: ev.tier, amount: ev.amount }); break;
      case 'cheer': s.bits += ev.amount || 0; s.cheers.push({ ...who, amount: ev.amount }); break;
      case 'raid': s.raids.push({ ...who, viewers: ev.amount }); break;
      default: return;
    }
    this.#changed();
  }

  onChat(m) {
    const s = this.current;
    if (!s || !m.login) return;
    s.chatMessages += 1;
    s.chatters[m.login] = (s.chatters[m.login] || 0) + 1;
    this.#changed(true);
  }

  async refreshClips(id) {
    const s = this.sessions.find((x) => x.id === id);
    if (!s) throw new Error('Эфир не найден');
    s.clips = await this.twitch.action('clipsBetween', { from: Date.parse(s.startedAt), to: s.endedAt || this.now() });
    this.#changed();
    return s.clips;
  }

  // ---------- Отписки ----------

  async checkFollowers() {
    if (!this.twitch.user || this.check.running) return null;
    this.check.running = true;
    this.check.error = '';
    this.#changed();
    try {
      const { list, complete } = await this.twitch.action('allFollowers', { limit: FOLLOWERS_LIMIT });
      const users = {};
      for (const f of list) users[f.id] = [f.login, f.name, f.followedAt];
      const old = readJson(this.files.followers, null);
      const found = [];
      if (old && old.channel === this.twitch.user.id && complete && old.complete !== false) {
        for (const [id, [login, name, followedAt]] of Object.entries(old.users || {})) {
          if (!users[id]) found.push({ id, login, name, followedAt, detectedAt: this.now() });
        }
      }
      fs.writeFileSync(this.files.followers, JSON.stringify({ channel: this.twitch.user.id, at: this.now(), complete, users }));
      if (found.length) {
        this.unfollows.push(...found);
        while (this.unfollows.length > MAX_UNFOLLOWS) this.unfollows.shift();
        fs.writeFile(this.files.unfollows, JSON.stringify(this.unfollows, null, 1), () => {});
        const s = this.current || this.#lastWithin(found[0].detectedAt);
        if (s) s.unfollows.push(...found.map(({ login, name, followedAt, detectedAt }) => ({ login, name, followedAt, at: detectedAt })));
      }
      Object.assign(this.check, {
        at: this.now(),
        total: list.length,
        error: complete ? '' : `Проверены первые ${FOLLOWERS_LIMIT} фолловеров — для большого канала отписки не ищутся`,
      });
      return found;
    } catch (e) {
      this.check.error = e.message;
      throw e;
    } finally {
      this.check.running = false;
      this.#changed();
    }
  }

  // отписку, найденную вскоре после эфира, относим к нему
  #lastWithin(at) {
    const s = this.sessions[this.sessions.length - 1];
    return s && s.endedAt && at - s.endedAt < FOLLOWERS_EVERY + 5 * 60_000 ? s : null;
  }

  clearUnfollows() {
    this.unfollows = [];
    fs.writeFile(this.files.unfollows, '[]', () => {});
    this.#changed();
  }

  // ---------- Для панели ----------

  #brief(s) {
    return {
      id: s.id,
      startedAt: s.startedAt,
      endedAt: s.endedAt,
      live: !s.endedAt,
      title: s.title,
      game: s.game,
      duration: (s.endedAt || this.now()) - Date.parse(s.startedAt),
      peak: s.peak,
      avg: s.viewerCount ? Math.round(s.viewerSum / s.viewerCount) : 0,
      follows: s.follows.length,
      followersDelta: s.followersStart != null && s.followersEnd != null ? s.followersEnd - s.followersStart : null,
      unfollows: s.unfollows.length,
      subs: s.subs.reduce((n, x) => n + (x.kind === 'gift' ? x.amount || 1 : 1), 0),
      bits: s.bits,
      raids: s.raids.length,
      clips: s.clips.length,
      chatMessages: s.chatMessages,
      chatters: Object.keys(s.chatters).length,
    };
  }

  summary() {
    return {
      sessions: this.sessions.slice(-30).reverse().map((s) => this.#brief(s)),
      unfollows: this.unfollows.slice(-200).reverse(),
      check: { ...this.check },
    };
  }

  session(id) {
    const s = this.sessions.find((x) => x.id === id);
    if (!s) throw new Error('Эфир не найден');
    const top = Object.entries(s.chatters).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([login, n]) => ({ login, n }));
    const { chatters, viewerSum, viewerCount, ...rest } = s;
    return { ...this.#brief(s), ...rest, topChatters: top };
  }

  #writeNow() {
    this.saveTimer = null;
    fs.writeFileSync(this.files.sessions, JSON.stringify(this.sessions));
  }

  #changed(quiet) {
    if (!this.saveTimer) { this.saveTimer = setTimeout(() => this.#writeNow(), 5000); this.saveTimer.unref?.(); }
    if (this.changeTimer) return;
    // сообщения чата приходят часто — панели обновляются не чаще раза в 3 секунды
    this.changeTimer = setTimeout(() => { this.changeTimer = null; this.onChange(this.summary()); }, quiet ? 3000 : 300);
    this.changeTimer.unref?.();
  }
}
