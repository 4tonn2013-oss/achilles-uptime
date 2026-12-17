// bun test railway   (MONITOR_TEST=1 ставится здесь до загрузки монитора)
import { beforeEach, describe, expect, test } from 'bun:test';

process.env.MONITOR_TEST = '1';
const { Monitor, TARGETS, MINUTE, STALE_AFTER, clock, duration, networkFailure, today } = await import('./monitor.ts');

const T0 = Date.UTC(2026, 11, 17, 5, 10, 0); // 09:10 в Тбилиси
const TOKEN = '123456:SECRET-token';

/** Мир вокруг монитора: что отвечают страницы, Telegram и интернет. */
class World {
  now = T0;
  page: Record<string, () => Response | Promise<Response>> = {};
  telegram: () => Response = () => Response.json({ ok: true });
  internet = true;
  sent: string[] = [];
  calls: string[] = [];
  logs: string[] = [];
  monitor = new Monitor({
    now: () => this.now,
    token: TOKEN,
    chat: '42',
    log: (l: string) => this.logs.push(l),
    fetch: async (url: string, init?: RequestInit) => {
      this.calls.push(url);
      if (!this.internet) throw Object.assign(new Error('Unable to connect'), { code: 'ConnectionRefused' });
      if (url.startsWith('https://api.telegram.org/bot')) {
        const res = this.telegram();
        if (res.ok && url.endsWith('/sendMessage')) this.sent.push(JSON.parse(String(init!.body)).text);
        return res;
      }
      const target = TARGETS.find((t) => t.url === url);
      if (!target) return new Response(null, { status: 204 });
      const alive = () => new Response('<title>Achilles</title>', { status: target.expect ?? 200 });
      return (this.page[target.key] ?? alive)();
    },
  });
  async minutes(n: number) {
    for (let i = 0; i < n; i++) {
      await this.monitor.round();
      this.now += MINUTE;
    }
  }
}

const silent = () => { throw Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' }); };
const status = (code: number) => () => new Response('Achilles', { status: code });

let w: World;
beforeEach(() => { w = new World(); });

describe('тревога', () => {
  test('всё работает - ни одного сообщения', async () => {
    await w.minutes(180);
    expect(w.sent).toEqual([]);
    expect(w.monitor.health().ok).toBe(true);
  });

  test('одна и две неудачи - тишина, третья - тревога', async () => {
    w.page.cabinet = status(502);
    await w.minutes(2);
    expect(w.sent).toEqual([]);
    await w.minutes(1);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]).toContain('Кабинет Achilles: отвечает ошибкой 502, с 09:10.');
    expect(w.sent[0]).not.toContain('Selectel');
  });

  test('выключен сервер: одно сообщение на кабинет и сайт, с подсказкой про Selectel, без фоновых задач', async () => {
    w.page = { cabinet: silent, scheduler: silent, db: silent, site: silent };
    await w.minutes(20);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]).toContain('Кабинет Achilles: не отвечает за 20 секунд');
    expect(w.sent[0]).toContain('Сайт ai.achilles.bz');
    expect(w.sent[0]).not.toMatch(/Фоновые задачи|База данных/);
    expect(w.sent[0].match(/my\.selectel\.ru/g)).toHaveLength(1);
  });

  test('сбой через раз тоже замечаем', async () => {
    let n = 0;
    w.page.cabinet = () => (++n % 3 === 0 ? new Response('Achilles') : new Response('', { status: 500 }));
    await w.minutes(8);
    expect(w.sent).toHaveLength(1);
  });

  test('редкие одиночные неудачи не копятся', async () => {
    let n = 0;
    w.page.cabinet = () => (++n % 2 === 0 ? new Response('Achilles') : new Response('', { status: 500 }));
    await w.minutes(120);
    expect(w.sent).toEqual([]);
  });

  test('код 200, но страница пустая - сбой', async () => {
    w.page.cabinet = () => new Response('');
    await w.minutes(3);
    expect(w.sent[0]).toContain('открывается не та страница');
  });

  test('упала база: страница входа открывается, а тревога приходит, без совета про Selectel', async () => {
    w.page.db = status(500);
    await w.minutes(3);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]).toContain('База данных Achilles: отвечает ошибкой 500');
    expect(w.sent[0]).not.toContain('Selectel');
  });

  test('совет про Selectel: нет, если висит только адрес фоновых задач, сертификат или круг перенаправлений', async () => {
    w.page.scheduler = silent;
    await w.minutes(10);
    w.page.cabinet = () => { throw Object.assign(new Error('x'), { code: 'CERT_HAS_EXPIRED' }); };
    await w.minutes(3);
    w.page.site = () => { throw Object.assign(new Error('x'), { code: 'TooManyRedirects' }); };
    await w.minutes(3);
    expect(w.sent).toHaveLength(3);
    expect(w.sent.join('\n')).not.toContain('Selectel');
    expect(w.sent[2]).toContain('страница перенаправляет по кругу');
  });

  test('сначала ошибка 502, потом сервер замолчал: совет приходит в напоминании', async () => {
    w.page.cabinet = status(502);
    await w.minutes(5);
    w.page.cabinet = silent;
    await w.minutes(60);
    expect(w.sent[0]).not.toContain('Selectel');
    expect(w.sent[1]).toContain('my.selectel.ru');
  });

  test('стоят фоновые задачи: тревога на десятой минуте, кабинет при этом в порядке', async () => {
    w.page.scheduler = status(503);
    await w.minutes(9);
    expect(w.sent).toEqual([]);
    await w.minutes(1);
    expect(w.sent[0]).toContain('Фоновые задачи Achilles: отвечает ошибкой 503');
    expect(w.sent[0]).not.toContain('Кабинет Achilles:');
  });
});

describe('напоминание и отбой', () => {
  test('простой 17.12: тревога, отбой, после включения старая отметка задач не даёт ложной тревоги', async () => {
    w.page.cabinet = silent; w.page.site = silent;
    await w.minutes(39);
    w.page = { scheduler: status(503) }; // сервер поднялся, отметка ещё старая
    await w.minutes(5);
    w.page = {};
    await w.minutes(30);
    expect(w.sent).toHaveLength(2);
    expect(w.sent[1]).toContain('✅ Восстановлено');
    expect(w.sent[1]).toContain('Кабинет Achilles: снова работает. Сбой длился 39 мин, с 09:10 до 09:49.');
  });

  test('напоминание раз в час', async () => {
    w.page.cabinet = silent;
    await w.minutes(3 + 60 * 3);
    const reminders = w.sent.filter((t) => t.includes('Сбой продолжается'));
    expect(w.sent).toHaveLength(4);
    expect(reminders).toHaveLength(3);
    expect(reminders[0]).toContain('уже 1 ч 2 мин');
  });

  test('одна удачная проверка посреди сбоя - ещё не отбой', async () => {
    w.page.cabinet = silent;
    await w.minutes(5);
    w.page = {};
    await w.minutes(1);
    w.page.cabinet = silent;
    await w.minutes(5);
    expect(w.sent).toHaveLength(1);
  });

  test('сервер включили, он сразу перезагрузился: ложной тревоги по фоновым задачам нет', async () => {
    for (const off of [35, 4]) {
      w.page = { cabinet: silent, site: silent };
      await w.minutes(off);
      w.page = { scheduler: status(503) };
      await w.minutes(6);
    }
    w.page = {};
    await w.minutes(60);
    expect(w.sent.join('\n')).not.toContain('Фоновые задачи');
  });

  test('сервер отвечает через раз: сутки без потока сообщений', async () => {
    let n = 0;
    w.page.cabinet = () => (n++ % 5 < 3 ? new Response('', { status: 502 }) : new Response('Achilles'));
    await w.minutes(24 * 60);
    const count = (head: string) => w.sent.filter((m) => m.startsWith(head)).length;
    expect(count('🔴 Сбой\n')).toBe(2);
    expect(count('✅')).toBe(1);
    expect(w.sent.length).toBeLessThan(30);
  });

  test('повтор в течение часа: отбой только после 30 минут без ошибок, с верным временем', async () => {
    w.page.cabinet = silent; await w.minutes(4);
    w.page = {}; await w.minutes(10);
    w.page.cabinet = silent; await w.minutes(4); // 09:24-09:27
    w.page = {}; await w.minutes(29);
    expect(w.sent).toHaveLength(3);
    await w.minutes(1);
    expect(w.sent[3]).toContain('с 09:24 до 09:28');
  });

  test('второй сбой через день даёт новую тревогу и быстрый отбой', async () => {
    for (let i = 0; i < 2; i++) {
      w.page.cabinet = silent;
      await w.minutes(4);
      w.page = {};
      await w.minutes(120);
    }
    expect(w.sent.map((t) => t.split('\n')[0])).toEqual(['🔴 Сбой', '✅ Восстановлено', '🔴 Сбой', '✅ Восстановлено']);
  });
});

describe('сам монитор', () => {
  test('у монитора пропала сеть - тревоги нет ни сразу, ни потом', async () => {
    w.internet = false;
    await w.minutes(30);
    w.internet = true;
    await w.minutes(10);
    expect(w.sent).toEqual([]);
    expect(w.logs).toContain('у монитора нет сети, круг не считаем');
  });

  test('Telegram не отвечал - сообщения дойдут потом, по порядку и по одному разу', async () => {
    w.telegram = () => new Response('', { status: 502 });
    w.page.cabinet = silent;
    await w.minutes(5);
    w.page = {};
    await w.minutes(5);
    expect(w.sent).toEqual([]);
    expect(w.monitor.health()).toMatchObject({ ok: false, telegram: false });
    w.telegram = () => Response.json({ ok: true });
    await w.minutes(3);
    expect(w.sent.map((t) => t.split('\n')[0])).toEqual(['🔴 Сбой', '✅ Восстановлено']);
    expect(w.monitor.health().ok).toBe(true);
  });

  test('Telegram молчит 12 часов посреди сбоя: потом приходят тревога и одно свежее напоминание', async () => {
    w.telegram = () => new Response('', { status: 502 });
    w.page.cabinet = silent;
    await w.minutes(12 * 60);
    w.telegram = () => Response.json({ ok: true });
    await w.minutes(1);
    expect(w.sent).toHaveLength(2);
    expect(w.sent[1]).toContain('уже 11 ч 2 мин');
  });

  test('Telegram принимает, но ответ теряется: копии не каждую минуту, а дальше всё доходит', async () => {
    let copies = 0;
    w.telegram = () => { copies++; throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); };
    w.page.cabinet = silent;
    await w.minutes(32);
    const sends = w.calls.filter((u) => u.endsWith('/sendMessage')).length;
    expect(copies).toBeGreaterThan(0);
    expect(sends).toBeLessThanOrEqual(8);
    w.telegram = () => Response.json({ ok: true });
    await w.minutes(6);
    expect(w.sent).toHaveLength(1);
  });

  test('отозванный токен виден в /health в пределах часа, без всякого сбоя', async () => {
    await w.minutes(2);
    expect(w.monitor.health().ok).toBe(true);
    w.telegram = () => new Response('', { status: 401 });
    await w.minutes(61);
    expect(w.monitor.health()).toMatchObject({ ok: false, telegram: false });
  });

  test('/health: до первого круга и после остановки - 503', async () => {
    expect(w.monitor.health().ok).toBe(false);
    await w.minutes(1);
    expect(w.monitor.health().ok).toBe(true);
    w.now += STALE_AFTER;
    expect(w.monitor.health().ok).toBe(false);
  });

  test('токен не попадает ни в лог, ни в сообщения, ни в /health', async () => {
    const real = w.monitor as any;
    w.telegram = () => { throw new Error(`fetch failed https://api.telegram.org/bot${TOKEN}/sendMessage`); };
    w.page.cabinet = silent;
    await w.minutes(5);
    expect(JSON.stringify([w.logs, real.queue, w.monitor.health()])).not.toContain('SECRET');
  });

  test('очередь не растёт без конца', () => {
    for (let i = 0; i < 500; i++) w.monitor.say(`x${i}`);
    expect(w.monitor.queue.length).toBe(50);
    expect(w.monitor.queue.at(-1)).toContain('x499');
  });
});

describe('тексты', () => {
  test('время Тбилиси и длительность', () => {
    expect(clock(T0)).toBe('09:10');
    expect(clock(T0, T0 + 24 * 60 * MINUTE)).toBe('17.12 09:10');
    expect(clock(Date.UTC(2026, 11, 17, 20, 5))).toBe('00:05');
    expect(today(Date.UTC(2026, 11, 17, 20, 5))).toBe('2026-12-18');
    expect([10_000, 59 * MINUTE, 60 * MINUTE, 135 * MINUTE].map(duration)).toEqual(['1 мин', '59 мин', '1 ч', '2 ч 15 мин']);
  });

  test('причины сети', () => {
    expect(networkFailure({ name: 'TimeoutError' }).text).toBe('не отвечает за 20 секунд');
    expect(networkFailure({ code: 'CERT_HAS_EXPIRED' }).text).toBe('ошибка сертификата сайта');
    expect(networkFailure({ code: 'ConnectionRefused' }).text).toBe('соединение не устанавливается');
    expect(networkFailure({ code: 'TooManyRedirects' }).kind).toBe('http');
    expect(networkFailure(undefined).text).toBe('соединение не устанавливается');
  });
});
