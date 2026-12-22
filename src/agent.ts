// Сервис-агент: запускает и останавливает реплики как процессы ОС
import 'reflect-metadata';
import { Body, Controller, Delete, Get, Module, Param, Post, UseGuards, ConflictException } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ChildProcess, spawn } from 'child_process';
import { join } from 'path';
import { TokenGuard } from './common';

const [FROM, TO] = (process.env.PORT_RANGE ?? '4000-4100').split('-').map(Number);
const replicas = new Map<string, { port: number; proc: ChildProcess }>();

@Controller('replicas')
@UseGuards(TokenGuard)
class AgentController {
  @Get()
  list() {
    return [...replicas].map(([id, r]) => ({ id, port: r.port, pid: r.proc.pid }));
  }

  // Конфигурация приходит в запросе и на диске агента не хранится
  @Post()
  create(@Body() body: { id: string; env?: Record<string, string> }) {
    const used = new Set([...replicas.values()].map((r) => r.port));
    let port = FROM;
    while (used.has(port)) port++;
    if (port > TO || replicas.has(body.id)) throw new ConflictException();
    const proc = spawn(process.execPath, [join(__dirname, 'workload.js')], {
      env: { ...process.env, ...body.env, CLUSTER_TOKEN: '', PORT: String(port), REPLICA_ID: body.id },
      stdio: 'inherit',
    });
    replicas.set(body.id, { port, proc });
    proc.on('exit', () => replicas.delete(body.id));
    return { id: body.id, port };
  }

  @Delete(':id')
  remove(@Param('id') id: string) {
    replicas.get(id)?.proc.kill('SIGKILL');
    replicas.delete(id);
    return { removed: id };
  }
}

@Module({ controllers: [AgentController] })
class AgentModule {}

for (const s of ['SIGINT', 'SIGTERM'] as const)
  process.on(s, () => { replicas.forEach((r) => r.proc.kill()); process.exit(0); });

NestFactory.create(AgentModule).then((app) => app.listen(Number(process.env.AGENT_PORT ?? 3001), '0.0.0.0'));
