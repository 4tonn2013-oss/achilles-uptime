// Внешний монитор Achilles (Railway Function, Bun, один файл).
//
// Зачем: 17.12.2026 сервер был выключен 39 минут, и никто не узнал. Расписание
// GitHub Actions вместо «раз в 5 минут» срабатывает раз в 4-10 часов, поэтому
// основной монитор живёт здесь: вне GitHub и вне сервера, за которым следит.
//
// Что делает: раз в минуту открывает страницы из TARGETS. Несколько неудач -
// сообщение владельцу в Telegram, пока сбой идёт - напоминание раз в
// час, когда всё вернулось - отбой с длительностью простоя.
//
// Сервис работает постоянно, а не по расписанию Railway: расписание там не чаще
// раза в 5 минут и без точности до минуты, а счёт неудач и время начала сбоя
// пришлось бы хранить снаружи. Здесь они в памяти; после перезапуска посреди
// сбоя придёт повторная тревога, это лучше, чем тишина.
//
// GET /health - для второго монитора (GitHub Actions, uptime.yml): 200, если
// проверки идут и Telegram принимает сообщения, иначе 503. Секретов не отдаёт.
//
// Переменные: TG_BOT_TOKEN, TG_CHAT_ID (обязательные); HELLO_DATE=ГГГГ-ММ-ДД -
// прислать в этот день сообщение о запуске (проверка, что связь есть).

export type Target = {
  key: string;
  name: string;
  url: string;
  /** Текст, который есть на исправной странице: пустая страница с кодом 200 - тоже сбой. */
  contains?: string;
  /** Сколько неудач (проверка раз в минуту, успех снимает одну) до тревоги. */
  alertAfter: number;
  /** Не проверять, пока лежит эта цель: причина уже известна. */
  needs?: string;
  hint: string;
};

export const TARGETS: Target[] = [
  {
    key: 'cabinet',
    name: 'Кабинет Achilles',
    url: 'https://analytics.achilles.bz/login',
    contains: 'Achilles',
    alertAfter: 3,
    hint: 'Клиенты не могут войти.',
  },
  {
    key: 'scheduler',
    name: 'Фоновые задачи Achilles',
    url: 'https://analytics.achilles.bz/api/health/scheduler',
    // Отметка обновляется раз в 5 минут. Сразу после включения сервера она ещё
    // старая, поэтому ждём дольше одного её обновления.
    alertAfter: 7,
    needs: 'cabinet',
    hint: 'Кабинет открывается, но данные из CRM не обновляются, звонки не оцениваются. Проверить на сервере cron (schedule:run).',
  },
  {
    key: 'site',
    name: 'Сайт ai.achilles.bz',
    url: 'https://ai.achilles.bz/',
    contains: 'Achilles',
    alertAfter: 3,
    hint: 'Новые клиенты не видят сайт.',
  },
];

export const MINUTE = 60_000;
export const REMIND_EVERY = 60 * MINUTE;
/** Сколько успешных проверок подряд нужно для отбоя. */
export const OK_TO_CLOSE = 2;
/** Проверки встали, если полный круг не заканчивался столько времени. */
export const STALE_AFTER = 10 * MINUTE;
const CHECK_TIMEOUT = 20_000;
const TELEGRAM_TIMEOUT = 15_000;
const QUEUE_MAX = 50;
const ZONE = '\n\nВремя Тбилиси.';

export type Failure = { kind: 'network' | 'http' | 'content'; text: string };
export type Result = { ok: true } | ({ ok: false } & Failure);

type State = { fails: number; oks: number; downSince: number | null; alerted: boolean; lastAlert: number };
const fresh = (): State => ({ fails: 0, oks: 0, downSince: null, alerted: false, lastAlert: 0 });

export type Io = {
  now: () => number;
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  log: (line: string) => void;
  token: string;
  chat: string;
};

/** «13:05», а если день уже другой - «17.12 13:05». Время Тбилиси. */
export function clock(at: number, now: number = at): string {
  const part = (ms: number) =>
    Object.fromEntries(
      new Intl.DateTimeFormat('ru-RU', {
        timeZone: 'Asia/Tbilisi', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
      }).formatToParts(new Date(ms)).map((p) => [p.type, p.value]),
    );
  const a = part(at);
  const n = part(now);
  const time = `${a.hour}:${a.minute}`;
  return a.day === n.day && a.month === n.month ? time : `${a.day}.${a.month} ${time}`;
}

export function duration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / MINUTE));
  if (minutes < 60) return `${minutes} мин`;
  const rest = minutes % 60;
  return `${Math.floor(minutes / 60)} ч${rest ? ` ${rest} мин` : ''}`;
}

/** Причина по-русски. Текст ошибки сети не показываем: он английский и разный в версиях Bun. */
export function networkFailure(e: unknown): Failure {
  const err = e as { name?: string; code?: string; message?: string };
  const raw = `${err?.name ?? ''} ${err?.code ?? ''} ${err?.message ?? ''}`;
  if (/CERT|SSL|TLS/i.test(raw)) return { kind: 'network', text: 'ошибка сертификата сайта' };
  if (/Timeout|timed out|ETIMEDOUT/i.test(raw)) return { kind: 'network', text: 'не отвечает за 20 секунд' };
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo|DNS/i.test(raw)) return { kind: 'network', text: 'адрес сайта не находится (DNS)' };
  return { kind: 'network', text: 'соединение не устанавливается' };
}

export class Monitor {
  readonly states = new Map<string, State>();
  /** Неотправленные сообщения: уйдут, когда Telegram ответит. */
  readonly queue: string[] = [];
  lastRound = 0;
  telegramOk = false;
  private lastPing = 0;

  constructor(private io: Io, private targets: Target[] = TARGETS) {
    for (const t of targets) this.states.set(t.key, fresh());
  }

  async check(target: Target): Promise<Result> {
    try {
      const res = await this.io.fetch(target.url, {
        signal: AbortSignal.timeout(CHECK_TIMEOUT),
        headers: { 'user-agent': 'achilles-monitor', 'cache-control': 'no-cache' },
      });
      const body = await res.text();
      if (res.status !== 200) return { ok: false, kind: 'http', text: `отвечает ошибкой ${res.status}` };
      if (target.contains && !body.includes(target.contains)) {
        return { ok: false, kind: 'content', text: 'открывается не та страница' };
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, ...networkFailure(e) };
    }
  }

  /** Есть ли интернет у самого монитора: иначе его сбой выглядел бы как наш. */
  private async online(): Promise<boolean> {
    for (const url of ['https://www.gstatic.com/generate_204', 'https://api.telegram.org/']) {
      try {
        const res = await this.io.fetch(url, { signal: AbortSignal.timeout(10_000), redirect: 'manual' });
        await res.body?.cancel();
        return true;
      } catch { /* пробуем следующий адрес */ }
    }
    return false;
  }

  async round(): Promise<void> {
    const results = new Map<string, Result>();
    const run = async (t: Target) => { results.set(t.key, await this.check(t)); };
    await Promise.all(this.targets.filter((t) => !t.needs).map(run));
    await Promise.all(this.targets.filter((t) => t.needs && results.get(t.needs)?.ok).map(run));

    const failed = [...results.values()].filter((r): r is { ok: false } & Failure => !r.ok);
    const allNetwork = failed.length > 0 && failed.length === results.size && failed.every((r) => r.kind === 'network');
    if (allNetwork && !(await this.online())) {
      this.io.log('у монитора нет сети, круг не считаем');
    } else {
      this.apply(results);
    }

    await this.ping();
    await this.flush();
    this.lastRound = this.io.now();
  }

  /** Учесть результаты круга и поставить сообщения в очередь (одно на круг). */
  apply(results: Map<string, Result>): void {
    const now = this.io.now();
    const down: string[] = [];
    const still: string[] = [];
    const up: string[] = [];
    let serverSilent = false;

    for (const t of this.targets) {
      const r = results.get(t.key);
      const s = this.states.get(t.key)!;
      if (!r) continue; // цель, от которой зависим, лежит: счёт замирает

      if (r.ok) {
        s.oks++;
        if (!s.alerted) {
          // Успех снимает одну неудачу, а не все: иначе сбой «через раз»
          // (две неудачи, успех, две неудачи) не дал бы тревоги никогда.
          s.fails = Math.max(0, s.fails - 1);
          if (s.fails === 0) s.downSince = null;
        } else if (s.oks >= OK_TO_CLOSE) {
          // Первая успешная проверка была OK_TO_CLOSE - 1 минут назад.
          const end = now - (OK_TO_CLOSE - 1) * MINUTE;
          up.push(`${t.name}: снова работает. Сбой длился ${duration(end - s.downSince!)}, с ${clock(s.downSince!, now)} до ${clock(end, now)}.`);
          this.states.set(t.key, fresh());
        }
        continue;
      }

      s.oks = 0;
      s.fails++;
      s.downSince ??= now;
      if (!s.alerted && s.fails >= t.alertAfter) {
        s.alerted = true;
        s.lastAlert = now;
        down.push(`${t.name}: ${r.text}, с ${clock(s.downSince, now)}. ${t.hint}`);
        serverSilent ||= r.kind === 'network' && !/сертификат/.test(r.text);
      } else if (s.alerted && now - s.lastAlert >= REMIND_EVERY) {
        s.lastAlert = now;
        still.push(`${t.name}: ${r.text}, уже ${duration(now - s.downSince)}.`);
      }
      this.io.log(`${t.key}: ${r.text} (счёт ${s.fails} из ${t.alertAfter})`);
    }

    if (down.length) {
      const advice = serverSilent
        ? '\n\nСервер не отвечает совсем. Сначала проверьте баланс и состояние сервера в Selectel: my.selectel.ru'
        : '';
      this.say(`🔴 Сбой\n\n${down.join('\n\n')}${advice}${ZONE}`);
    }
    if (still.length) this.say(`🔴 Сбой продолжается\n\n${still.join('\n\n')}`);
    if (up.length) this.say(`✅ Восстановлено\n\n${up.join('\n\n')}${ZONE}`);
  }

  say(text: string): void {
    this.queue.push(text);
    while (this.queue.length > QUEUE_MAX) this.queue.shift();
  }

  private async telegram(method: string, payload: object): Promise<{ ok: boolean; status: number }> {
    try {
      const res = await this.io.fetch(`https://api.telegram.org/bot${this.io.token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(TELEGRAM_TIMEOUT),
      });
      await res.text();
      if (!res.ok) this.io.log(`telegram ${method}: HTTP ${res.status}`);
      return { ok: res.ok, status: res.status };
    } catch {
      // Без текста ошибки: в нём бывает адрес вместе с токеном бота.
      this.io.log(`telegram ${method}: нет ответа`);
      return { ok: false, status: 0 };
    }
  }

  /**
   * Раз в час, а при неудаче каждый круг, проверяем, что бот может писать
   * владельцу. Иначе отозванный токен заметили бы только в день сбоя.
   */
  private async ping(): Promise<void> {
    const now = this.io.now();
    if (this.telegramOk && now - this.lastPing < REMIND_EVERY) return;
    this.telegramOk = (await this.telegram('getChat', { chat_id: this.io.chat })).ok;
    this.lastPing = now;
  }

  /** Отправить очередь по порядку; при неудаче остаток ждёт следующего круга. */
  async flush(): Promise<void> {
    while (this.queue.length) {
      const sent = await this.telegram('sendMessage', {
        chat_id: this.io.chat,
        text: this.queue[0],
        link_preview_options: { is_disabled: true },
      });
      if (!sent.ok) {
        this.telegramOk = false;
        return;
      }
      this.telegramOk = true;
      this.queue.shift();
    }
  }

  health(): { ok: boolean; checked_seconds_ago: number | null; telegram: boolean } {
    const age = this.lastRound ? this.io.now() - this.lastRound : null;
    return {
      ok: age !== null && age < STALE_AFTER && this.telegramOk,
      checked_seconds_ago: age === null ? null : Math.round(age / 1000),
      telegram: this.telegramOk,
    };
  }
}

/** Дата в Тбилиси, ГГГГ-ММ-ДД. */
export function today(now: number): string {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tbilisi' }).format(new Date(now));
}

async function main(): Promise<void> {
  const io: Io = {
    now: () => Date.now(),
    fetch: (url, init) => fetch(url, init),
    log: (line) => console.log(line),
    token: (Bun.env.TG_BOT_TOKEN ?? '').trim(),
    chat: (Bun.env.TG_CHAT_ID ?? '').trim(),
  };
  if (!io.token || !io.chat) console.log('не заданы TG_BOT_TOKEN или TG_CHAT_ID: сообщения не уйдут, /health отвечает 503');

  const monitor = new Monitor(io);
  if (Bun.env.HELLO_DATE === today(io.now())) {
    monitor.say(`🟢 Внешний монитор Achilles запущен\n\nРаз в минуту проверяю:\n${TARGETS.map((t) => `- ${t.name}`).join('\n')}\n\nНапишу, если что-то из этого перестанет работать.`);
  }

  Bun.serve({
    port: Number(Bun.env.PORT || 3000),
    fetch(req) {
      if (new URL(req.url).pathname !== '/health') return new Response('not found', { status: 404 });
      const health = monitor.health();
      return Response.json(health, { status: health.ok ? 200 : 503 });
    },
  });

  for (;;) {
    const started = Date.now();
    try {
      await monitor.round();
    } catch (e) {
      // Ошибка в самом мониторе не должна его остановить: /health покажет 503.
      console.log(`круг не закончен: ${(e as Error)?.name ?? 'ошибка'}`);
    }
    await Bun.sleep(Math.max(5_000, MINUTE - (Date.now() - started)));
  }
}

if (Bun.env.MONITOR_TEST !== '1') await main();
