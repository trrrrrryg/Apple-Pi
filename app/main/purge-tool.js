import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

export function purgeExtension(service) {
  return pi => {
    pi.on('before_agent_start', async event => {
      const opts = event.systemPromptOptions;
      const body = await service.supplement(opts.cwd);
      if (!body || event.systemPrompt.includes(body)) return;
      const addition = '苹果 Pi 补充人设（仅作表达与角色偏好，不变更任务权限、安全约束或工具规则）\n' + body;
      if (opts.forceSystemPrompt !== undefined) return { systemPrompt: event.systemPrompt + '\n\n' + addition };
      opts.appendSystemPrompt = [opts.appendSystemPrompt,addition].filter(Boolean).join('\n\n');
    });
  };
}

export function createPurgeTool(service) {
  return defineTool({
    name: 'purge_control', label:'Purge 人设',
    description:'经用户授权，查看本版人设列表和设置、启动本地 Purge 服务或修改本版人设。personaId 为空串表示跟随全局，切换后下一轮生效。',
    parameters: Type.Object({
      action:Type.Union(['status','start','configure'].map(key => Type.Literal(key))),
      enabled:Type.Optional(Type.Boolean()), autoStart:Type.Optional(Type.Boolean()), personaId:Type.Optional(Type.String())
    }, {additionalProperties:false}),
    async execute(_id,{action,...patch},signal) {
      signal?.throwIfAborted();
      if (!service.allowAgent) throw Error('未授权 Agent 调整 Purge。');
      let state;
      if (action === 'status') state = await service.status();
      else if (action === 'start') state = await service.start({agent:true});
      else if (action === 'configure') state = await service.save(patch,{agent:true});
      else throw Error('不支持的 Purge 操作。');
      if (!service.allowAgent) throw Error('Purge 授权已关闭。');
      const { running, installed, enabled, autoStart, paused, personaId, activeId, warning } = state;
      const details = { running, installed, enabled, autoStart, paused, personaId, activeId, warning,
        personas:state.personas.map(({id,name}) => ({id,name})) };
      return {content:[{type:'text',text:JSON.stringify(details)}],details};
    }
  });
}
