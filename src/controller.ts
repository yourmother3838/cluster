// Сервис-контроллер: API, service discovery, прокси и балансировщик
import 'reflect-metadata';
import { Body, Controller, Delete, Get, Module, Post, UseGuards } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { IncomingMessage, request, ServerResponse } from 'http';
import { ClusterService } from './cluster.service';
import { TokenGuard } from './common';

@Controller()
class ApiController {
  constructor(private readonly cluster: ClusterService) {}

  @Get('status')
  status() { return this.cluster.status(); }

  @Post('scale') @UseGuards(TokenGuard)
  scale(@Body('replicas') n: number) { this.cluster.scale(n); return this.cluster.status(); }

  @Post('hosts') @UseGuards(TokenGuard)
  add(@Body('url') url: string) { this.cluster.addHost(url); return this.cluster.status(); }

  @Delete('hosts') @UseGuards(TokenGuard)
  remove(@Body('url') url: string) { this.cluster.removeHost(url); return this.cluster.status(); }
}

@Module({ controllers: [ApiController], providers: [ClusterService] })
class ControllerModule {}

async function main() {
  const app = await NestFactory.create(ControllerModule);
  const cluster = app.get(ClusterService);
  // /api/* проксируется на реплики
  app.use('/api', (req: IncomingMessage, res: ServerResponse) => {
    const target = cluster.pick();
    if (!target) return void res.writeHead(503).end('no healthy replicas');
    const proxy = request({ ...target, path: req.url, method: req.method, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode!, r.headers);
      r.pipe(res);
    });
    proxy.on('error', () => res.writeHead(502).end('replica error'));
    req.pipe(proxy);
  });
  await app.listen(Number(process.env.PORT ?? 3000), '0.0.0.0');
}
void main();
