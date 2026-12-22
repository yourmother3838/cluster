// Сервис полезной нагрузки: эмулирует работу CPU и сообщает свою загрузку
import 'reflect-metadata';
import { Controller, Get, Module, Query } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';

const started = Date.now();
// load: доля времени (%), когда реплика занята запросами; не зависит от числа ядер
let load = 0;
let active = 0;
let busyMs = 0;
let since = 0;
let lastAt = Date.now();
setInterval(() => {
  const now = Date.now();
  if (active) { busyMs += now - since; since = now; }
  load = Math.min(100, Math.round((busyMs * 100) / (now - lastAt)));
  busyMs = 0;
  lastAt = now;
}, 2000);

// по одному куску 20 мс за раз, чтобы /health отвечал при любой очереди
let queue = Promise.resolve();
const burn = () =>
  (queue = queue.then(() => new Promise<void>((done) => setImmediate(() => {
    const end = Date.now() + 20;
    while (Date.now() < end);
    done();
  }))));

@Controller()
class WorkController {
  @Get('health')
  health() {
    return { id: process.env.REPLICA_ID, load, uptimeSec: Math.round((Date.now() - started) / 1000) };
  }

  @Get('work')
  async work(@Query('ms') ms?: string) {
    let left = Math.min(Number(ms ?? process.env.WORK_MS) || 100, 5000);
    if (!active++) since = Date.now();
    for (; left > 0; left -= 20) await burn();
    if (!--active) busyMs += Date.now() - since;
    return { done: true, replica: process.env.REPLICA_ID };
  }
}

@Module({ controllers: [WorkController] })
class WorkModule {}

NestFactory.create(WorkModule, { logger: ['error'] }).then((app) => app.listen(Number(process.env.PORT), '0.0.0.0'));
