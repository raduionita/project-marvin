import * as http from 'http';

import { System } from '../types.js';
import * as constants from '../constants.js';
import ServeCommand from '../commands/serve.js';
import logger from '../logger.js';

export default class HttpSystem extends System {
  private port: number = 7331;
  private host: string = '127.0.0.1';
  private server: http.Server | undefined;

  public async load(): Promise<void> {
    logger.debug('[HttpSystem.load]');

    this.port = this.engine.config.settings.port || 7331;
    this.host = this.engine.config.settings.host || '127.0.0.1';

    this.server = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', `http://localhost:${this.port}`);
      const command = url.pathname.split('/')[1];

      // unknown command -> 404
      if (!command) {
        this.handleUnknown(req, res);
        return;
      }

      // health check 
      if (command === '_health') {
        this.handleHealth(req, res);
        return;
      }

      // verify apiToken (if configured)
      if (!this.isAuth(url, req.headers)) {
        this.handleNoAuth(res);
        return;
      }

      logger.debug('[HttpSystem.load]', `command: ${command}`);

      try {
        switch (command) {
          case 'reload':
            await this.handleReload(req, res);
            break;
          case 'status':
            await this.handleStatus(req, res);
            break;
          case 'pause':
            await this.handlePause(req, res);
            break;
          case 'resume':
            await this.handleResume(req, res);
            break;
          case 'chat':
            await this.handleChat(req, res);
            break;
          default:
            await this.handleUnknown(req, res);
            return;
        }
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: (err as Error).message }));
      }
    });

    this.server.on('error', this.handleError.bind(this));
    await this.listen();
  }

  public drop(): Promise<void> {
    logger.debug('[HttpSystem.drop]');

    return new Promise<void>((resolve) => {
      if (this.server) {
        this.server.close((error?: Error|undefined) => {
          if (error) {
            logger.error('[HttpSystem.drop]', 'error:', error);
          } else {
            logger.debug('[HttpSystem.drop]', 'closed');
          }
          resolve();
        });
        this.server = undefined;
      } else {
        logger.debug('[HttpSystem.drop]', 'already closed');
        resolve();
      }
    });
  }

  // health probe for the engine monitor: the API is up while it is listening
  public ping(): boolean {
    return this.server?.listening === true;
  }

  private async listen() {
    logger.debug('[HttpSystem.listen]', `binding API server on ${this.host}:${this.port}`);

    return new Promise<void>((resolve) => {
      const server = this.server!;
      // a bind error (port in use) must settle the promise: the monitor then
      // sees an offline system and rebuilds it instead of the load hanging
      const onError = () => {
        logger.warn('[HttpSystem.listen]', `cannot bind ${this.host}:${this.port}, API server is offline`);
        resolve();
      };

      server.once('error', onError);
      server.listen(this.port, this.host, () => {
        server.off('error', onError);
        logger.debug('[HttpSystem.listen]', `API server listening on ${this.host}:${this.port}`);
        resolve();
      });
    });
  }

  private isAuth(url: URL, headers: http.IncomingMessage['headers']) {
    const token = this.engine.config.settings.apiToken;
    if (token && token !== 'changeme') {
      const authHeader = headers['authorization'] || '';
      const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
      const queryToken = url.searchParams.get('token');
      const provided = bearer || queryToken;
      if (provided === token) {
        return true;
      }
    }
    return false;
  }

  private handleNoAuth(res: http.ServerResponse) {
    logger.debug('[HttpSystem.handleNoAuth]');

    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
  }

  private async handleError(err: Error) {
    logger.error('[HttpSystem.load]', 'error:', err);
  }

  private async handleHealth(req: http.IncomingMessage, res: http.ServerResponse) {
    logger.debug('[HttpSystem.handleHealth]');

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, data: {} }));
  }

  private async handleStatus(req: http.IncomingMessage, res: http.ServerResponse) {
    logger.debug('[HttpSystem.handleStatus]');

    // TODO: add more info: models, channels, agents, tools
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, data: this.engine.readStatus() }));
  }

  private async handlePause(req: http.IncomingMessage, res: http.ServerResponse) {
    logger.debug('[HttpSystem.handlePause]');

    const paused = this.engine.pause();
    if (!paused) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'engine is not running or is already paused' }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, data: this.engine.readStatus() }));
  }

  private async handleResume(req: http.IncomingMessage, res: http.ServerResponse) {
    logger.debug('[HttpSystem.handleResume]');

    const resumed = this.engine.resume();
    if (!resumed) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'engine is not running or is not paused' }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, data: this.engine.readStatus() }));
  }

  private async handleReload(req: http.IncomingMessage, res: http.ServerResponse) {
    logger.debug('[HttpSystem.handleReload]');
    await this.engine.execReload();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, data: {} }));
  }

  private async handleChat(req: http.IncomingMessage, res: http.ServerResponse) {
    logger.debug('[HttpSystem.handleChat]', 'body:', req.url);
    
    try {
      // read body as JSON
      const body = await new Promise<{[key: string]: any}>((resolve, reject) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          try {
            const raw = Buffer.concat(chunks).toString('utf8');
            resolve(raw ? JSON.parse(raw) : null);
          } catch (err) {
            reject(err);
          }
        });
        req.on('error', reject);
      });
      
      if (!body.message) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Missing "message" in body' }));
        return;
      }
      
      const message = body.message as string;
      const chatId = body.chatId || `http-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const agentId = (body.agentId as string) || this.engine.config.settings.name; // default to marvin (orchestrator)

      const agent = this.engine.agents[agentId];
      if (!agent) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: `agent "${agentId}" not found` }));
        return;
      }

      // send message to the LLM
      const result = await agent.sendChat(chatId, message);
      if (result.error) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: `(ServeCommand.sendMessage ERROR - no LLM result: ${result.error})` }));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        data: {
          content: result.content,
          steps: result.steps,
          agentId: agentId,
          chatId: chatId,
        },
      }));
    } catch (err) {
      logger.error('[HttpSystem.handleChat]', 'error:', err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: (err as Error).message }));
    }
  }

  private async handleUnknown(req: http.IncomingMessage, res: http.ServerResponse) {
    logger.debug('[HttpSystem.handleUnknown]');

    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Unknown command' }));
  }
}
