import { BadRequestException, Injectable, OnModuleInit } from '@nestjs/common';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { randomUUID } from 'crypto';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { TOKEN } from './common';

interface Config { replicas: number; max: number; scaleUpLoad: number; scaleDownLoad: number; cooldownSec: number; env: Record<string, string> }
interface Replica { id: string; host: string; port: number; state: 'starting' | 'healthy' | 'unhealthy'; load: number; uptimeSec: number; createdAt: number; fails: number }

const HOSTS_FILE = process.env.HOSTS_FILE ?? 'hosts.json';

async function call(url: string, method = 'GET', body?: unknown): Promise<any> {
  const res = await fetch(url, {
    method,
    headers: { 'x-token': TOKEN, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(1500),
  });
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return res.json();
}

async function loadConfig(): Promise<Config> {
  const { S3_BUCKET, S3_ENDPOINT, S3_KEY = 'workload.json' } = process.env;
  if (!S3_BUCKET) return JSON.parse(readFileSync('configs/workload.json', 'utf8'));
  const s3 = new S3Client({ endpoint: S3_ENDPOINT, region: process.env.AWS_REGION ?? 'us-east-1', forcePathStyle: true });
  const obj = await s3.send(new GetObjectCommand({ Bucket: S3_BUCKET, Key: S3_KEY }));
  return JSON.parse(await obj.Body!.transformToString());
}

@Injectable()
export class ClusterService implements OnModuleInit {
  private cfg!: Config;
  private base = 0;  // задано пользователем
  private extra = 0; // добавлено автомасштабированием
  private hosts = new Map<string, { online: boolean; fails: number }>();
  private replicas = new Map<string, Replica>();
  private events: string[] = [];
  private scaledAt = Date.now();
  private next = 0;

  async onModuleInit() {
    this.cfg = await loadConfig();
    this.base = this.cfg.replicas;
    const saved: string[] = existsSync(HOSTS_FILE) ? JSON.parse(readFileSync(HOSTS_FILE, 'utf8')) : [];
    saved.forEach((h) => this.hosts.set(h, { online: false, fails: 0 }));
    const loop = async () => {
      await this.tick().catch((e) => this.log(`ошибка: ${e.message}`));
      setTimeout(loop, 2000);
    };
    void loop();
  }

  private log(msg: string) {
    console.log(msg);
    this.events = [`${new Date().toISOString()} ${msg}`, ...this.events].slice(0, 30);
  }

  addHost(url: string) {
    if (!/^http:\/\/[\w.-]+:\d+$/.test(url ?? '')) throw new BadRequestException('url: http://IP:PORT');
    if (!this.hosts.has(url)) this.hosts.set(url, { online: false, fails: 0 });
    this.save();
    this.log(`добавлен хост ${url}`);
  }

  removeHost(url: string) {
    // сначала гасим реплики на выводимом хосте
    this.onHost(url).forEach((r) => void this.destroy(r));
    this.hosts.delete(url);
    this.save();
    this.log(`удалён хост ${url}`);
  }

  private save() {
    writeFileSync(HOSTS_FILE, JSON.stringify([...this.hosts.keys()]));
  }

  scale(n: number) {
    if (!Number.isInteger(n) || n < 0 || n > this.cfg.max) throw new BadRequestException(`replicas: 0..${this.cfg.max}`);
    this.base = n;
    this.extra = 0;
    this.scaledAt = Date.now();
    this.log(`запрошено реплик: ${n}`);
  }

  private onHost(host: string) {
    return [...this.replicas.values()].filter((r) => r.host === host);
  }

  // Обнаружение: спрашиваем у каждого агента, что на нём запущено
  private async discover(url: string) {
    const host = this.hosts.get(url)!;
    try {
      const list: { id: string; port: number }[] = await call(`${url}/replicas`);
      if (!host.online) this.log(`хост ${url} в сети`);
      host.online = true;
      host.fails = 0;
      for (const { id, port } of list)
        if (!this.replicas.has(id))
          this.replicas.set(id, { id, port, host: url, state: 'starting', load: 0, uptimeSec: 0, createdAt: Date.now(), fails: 0 });
      for (const r of this.onHost(url))
        if (!list.some((x) => x.id === r.id)) {
          this.replicas.delete(r.id);
          this.log(`реплика ${r.id} остановилась`);
        }
    } catch {
      if (++host.fails < 2) return;
      if (host.online) this.log(`хост ${url} недоступен`);
      host.online = false;
      this.onHost(url).forEach((r) => this.replicas.delete(r.id));
    }
  }

  private async check(r: Replica) {
    try {
      const h = await call(`http://${new URL(r.host).hostname}:${r.port}/health`);
      Object.assign(r, { state: 'healthy', load: h.load, uptimeSec: h.uptimeSec, fails: 0 });
    } catch {
      if (r.state === 'starting' && Date.now() - r.createdAt < 15000) return;
      r.state = 'unhealthy';
      if (++r.fails >= 3) await this.destroy(r);
    }
  }

  private async create(host: string) {
    const id = randomUUID().slice(0, 8);
    const { port } = await call(`${host}/replicas`, 'POST', { id, env: this.cfg.env });
    this.replicas.set(id, { id, host, port, state: 'starting', load: 0, uptimeSec: 0, createdAt: Date.now(), fails: 0 });
    this.log(`создана реплика ${id} на ${host}`);
  }

  private async destroy(r: Replica) {
    await call(`${r.host}/replicas/${r.id}`, 'DELETE').catch(() => undefined);
    this.replicas.delete(r.id);
    this.log(`удалена реплика ${r.id} на ${r.host}`);
  }

  private autoscale() {
    const healthy = [...this.replicas.values()].filter((r) => r.state === 'healthy');
    if (!healthy.length || Date.now() - this.scaledAt < this.cfg.cooldownSec * 1000) return;
    const avg = healthy.reduce((s, r) => s + r.load, 0) / healthy.length;
    if (avg > this.cfg.scaleUpLoad && this.base + this.extra < this.cfg.max) this.extra++;
    else if (avg < this.cfg.scaleDownLoad && this.extra > 0) this.extra--;
    else return;
    this.scaledAt = Date.now();
    this.log(`автомасштабирование: нагрузка ${Math.round(avg)}%, нужно ${this.base + this.extra}`);
  }

  private async tick() {
    await Promise.all([...this.hosts.keys()].map((h) => this.discover(h)));
    await Promise.all([...this.replicas.values()].map((r) => this.check(r)));
    this.autoscale();

    const online = [...this.hosts].filter(([, h]) => h.online).map(([url]) => url);
    if (!online.length) return;
    const count = (h: string) => this.onHost(h).length;
    const least = () => [...online].sort((a, b) => count(a) - count(b))[0];
    const busiest = () => [...online].sort((a, b) => count(b) - count(a))[0];
    const desired = this.base + this.extra;

    while (this.replicas.size < desired) await this.create(least());
    while (this.replicas.size > desired) await this.destroy(this.onHost(busiest()).at(-1)!);

    // Балансировка: сначала поднимаем на свободной ноде, лишнюю уберём на следующем шаге
    const allHealthy = [...this.replicas.values()].every((r) => r.state === 'healthy');
    if (allHealthy && count(busiest()) - count(least()) > 1) await this.create(least());
  }

  // Round-robin по здоровым репликам
  pick() {
    const list = [...this.replicas.values()].filter((r) => r.state === 'healthy');
    const r = list[this.next++ % (list.length || 1)];
    return r && { hostname: new URL(r.host).hostname, port: r.port };
  }

  status() {
    return {
      desired: this.base + this.extra,
      requested: this.base,
      autoscaled: this.extra,
      running: [...this.replicas.values()].filter((r) => r.state === 'healthy').length,
      hosts: [...this.hosts].map(([url, h]) => ({ url, online: h.online, replicas: this.onHost(url).length })),
      replicas: [...this.replicas.values()].map(({ id, host, port, state, load, uptimeSec }) => ({ id, host, port, state, load, uptimeSec })),
      events: this.events,
    };
  }
}
