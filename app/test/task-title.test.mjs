import test from 'node:test';
import assert from 'node:assert/strict';
import { TaskTitle, provisionalTitle } from '../renderer/task-title.js';
import { createPlanTools } from '../main/plan-tools.js';

test('plan tools emit optional task titles and replans take precedence', async () => {
  const events = []; const tools = createPlanTools(e => events.push(e));
  const create = tools.find(t => t.name === 'plan_create'); const replan = tools.find(t => t.name === 'plan_replan');
  const items = [{text:'检查环境'}, {text:'安装依赖'}];
  await create.execute('c1', {items});
  assert.equal(events[0].taskTitle, undefined);
  await create.execute('c2', {items, taskTitle:'配置工作环境'});
  await replan.execute('r1', {planId:'p', reason:'调整', items, taskTitle:'安装并配置项目'});
  const title = new TaskTitle(); events.forEach(e => title.plan(e));
  assert.equal(title.title, '安装并配置项目');
  title.plan({action:'create', taskTitle:'忽略未执行计划'});
  assert.equal(title.title, '安装并配置项目');
});

test('only successful executed tool results contribute artifact and repository titles', () => {
  const title = new TaskTitle();
  title.start('1','write',{path:'C:\\private\\report.pdf'});
  assert.equal(title.title, '');
  title.result({toolCallId:'1',isError:true}); assert.equal(title.title,'');
  title.start('2','write',{path:'C:\\private\\report.pdf'});
  title.result({toolCallId:'2',applePiExecuted:false}); assert.equal(title.title,'');
  title.start('3','write',{path:'C:\\private\\report.pdf'});
  title.result({toolCallId:'3'}); assert.equal(title.title,'生成 report.pdf');
  title.start('4','bash',{command:'git clone https://example.com/team/demo.git'});
  title.result({toolCallId:'4'}); assert.equal(title.title,'克隆 demo');
  title.start('5','bash',{command:'npm install --secret=hidden'});
  title.result({toolCallId:'5'}); assert.equal(title.title,'安装并配置 demo');
  assert.doesNotMatch(title.title,/private|https|secret|npm/);
});

test('reply heading, privacy filtering, provisional and separate turns', () => {
  const first = new TaskTitle(); first.reply('# 修复登录界面\n完成');
  assert.equal(first.title,'修复登录界面');
  const second = new TaskTitle(); second.reply('# 验证结果\n完成');
  assert.equal(second.title,'');
  second.plan({action:'create',toolCallId:'x',taskTitle:'password=secret'});
  assert.equal(second.title,'');
  assert.equal(provisionalTitle('请帮我整理报告'), '整理报告');
  assert.equal(provisionalTitle('', 'C:\\private\\report.pdf'), 'report.pdf');
  assert.equal(provisionalTitle('git clone private-repo'), '新对话');
  assert.equal(provisionalTitle('登录 user@example.com'), '新对话');
});
