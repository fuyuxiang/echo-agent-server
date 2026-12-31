import { useEffect, useRef, useState } from 'react'
import { Alert, Button, Card, Checkbox, Collapse, Form, Input, InputNumber, Select, Space, Switch, Tag, message } from 'antd'
import { LoadingState } from '../components/PageFeedback'
import GatewaySettings from '../components/GatewaySettings'
import * as api from '../api'
import * as ops from '../api/operations'
import type { ConnectionCheck, ModelConfig as Config, ModelTarget } from '../types'
import { fmtTime } from '../utils/format'
import { arkAgentPlanModels, isArkAgentPlanBaseUrl } from '../../../src/models/ark-agent-plan'

type Section = ModelTarget | 'advanced'
type SectionProps = { cfg: Config; reload: () => Promise<void> }
const titles = { chat: '主模型', embed: '语义检索', rerank: '检索精排', advanced: '高级设置' }
const help = {
  chat: '用于日常对话、推理与知识问答。支持图片的模型可以接收客户端发送的图文消息。',
  embed: '将文档和问题转换为向量。测试连接会检查返回的向量维度。',
  rerank: '对召回的文档重新排序。关闭后保留检索顺序，已填写的连接信息会保留。'
}

function initialValues(cfg: Config, section: Section) {
  switch (section) {
    case 'chat': return {
      chatProvider: cfg.chatProvider ?? 'openai-compatible', chatModel: cfg.chatModel ?? '',
      chatBaseUrl: cfg.chatBaseUrl ?? '', projectChatModels: cfg.projectChatModels ?? []
    }
    case 'embed': return { embedUrl: cfg.embedUrl ?? '', embedModel: cfg.embedModel ?? 'embed-pro', embedDim: cfg.embedDim ?? 1024 }
    case 'rerank': return { rerankEnabled: cfg.rerankEnabled ?? true, rerankUrl: cfg.rerankUrl ?? '', rerankModel: cfg.rerankModel ?? 'rerank-pro' }
    case 'advanced': return {
      vlmUrl: cfg.vlmUrl ?? '', vlmModel: cfg.vlmModel ?? '', vlmUseChat: !!cfg.vlmUseChat,
      ocrUrl: cfg.ocrUrl ?? '', transcribeUrl: cfg.transcribeUrl ?? '',
      transcribeModel: cfg.transcribeModel ?? 'whisper-1', transcribeTimeoutMs: cfg.transcribeTimeoutMs ?? 600000,
      requiredCapabilities: cfg.requiredCapabilities ?? ['chat']
    }
  }
}

function KeyField({ name, saved, label, clearName, disabled = false }: {
  name: string; saved?: boolean; label: string; clearName: string; disabled?: boolean
}) {
  const form = Form.useFormInstance()
  const clear = Form.useWatch(clearName, form)
  return <div>
    <Form.Item name={name} label={label} rules={name === 'chatKey' && !saved
      ? [{ required: true, whitespace: true, message: '请填写上游 API Key' }] : []} extra={saved
      ? <Form.Item noStyle name={clearName} valuePropName="checked">
          <Checkbox disabled={disabled || undefined} onChange={() => form.setFieldValue(name, undefined)}>清除已保存的密钥</Checkbox>
        </Form.Item> : undefined}>
      <Input.Password autoComplete="new-password" disabled={disabled || clear || undefined}
        placeholder={clear ? '保存后清除' : saved ? '已保存，留空保留原密钥' : name === 'chatKey' ? '填写上游密钥' : '可选，无需鉴权时留空'} />
    </Form.Item>
  </div>
}

function MainFields({ cfg }: { cfg: Config }) {
  const form = Form.useFormInstance()
  const baseUrl = Form.useWatch('chatBaseUrl', form) ?? cfg.chatBaseUrl
  const arkPlan = isArkAgentPlanBaseUrl(baseUrl)
  return <>
    {cfg.credentialError && <Alert showIcon type="error" message="主模型密钥无法解密，请重新填写" />}
    <div className="model-fields">
      {!arkPlan && <Form.Item name="chatProvider" label="接口类型" rules={[{ required: true }]}>
        <Select options={[
          { value: 'openai-compatible', label: 'OpenAI 兼容服务（含 MiniMax）' },
          { value: 'openai', label: 'OpenAI 官方接口' }
        ]} />
      </Form.Item>}
      {!arkPlan && <Form.Item name="chatModel" label="主模型名称" rules={[{ required: true, whitespace: true, message: '请填写模型名称' }]}>
        <Input placeholder="填写供应商提供的模型名称" />
      </Form.Item>}
      <Form.Item name="chatBaseUrl" label="上游 Base URL" extra={arkPlan
        ? `会向客户端提供 ${arkAgentPlanModels.length} 个火山方舟 Agent Plan 模型。`
        : '使用 OpenAI 官方接口时可留空'}>
        <Input placeholder="https://example.com/v1" autoComplete="off" />
      </Form.Item>
      <KeyField name="chatKey" saved={cfg.hasCredential} label="上游 API Key" clearName="clearCredential" />
    </div>
    {!arkPlan && <Form.Item name="projectChatModels" label="项目可选模型" extra="与主模型共用连接。按回车或逗号添加，留空时项目仅使用主模型。">
      <Select mode="tags" tokenSeparators={[',', '，']} maxCount={40} placeholder="可选，填写额外授权的模型名称" />
    </Form.Item>}
  </>
}

function SearchFields({ cfg, target, disabled }: { cfg: Config; target: 'embed' | 'rerank'; disabled: boolean }) {
  const embed = target === 'embed'
  return <div className="model-fields">
    <Form.Item name={target + 'Url'} label={embed ? '嵌入接口地址' : '精排接口地址'}
      rules={!embed && !disabled ? [{ required: true, whitespace: true, message: '请填写精排接口地址' }] : []}
      extra={embed ? '填写完整接口路径，留空时不提供真实语义检索。' : '请填写包含精排路径的完整地址。'}>
      <Input disabled={disabled || undefined} placeholder={embed ? 'https://example.com/v1/embeddings' : 'https://example.com/v1/rerank'} />
    </Form.Item>
    <KeyField name={target + 'Key'} disabled={disabled || undefined} saved={embed ? cfg.hasEmbedKey : cfg.hasRerankKey}
      label={embed ? '嵌入 API Key' : '精排 API Key'} clearName={embed ? 'clearEmbedKey' : 'clearRerankKey'} />
    <Form.Item name={target + 'Model'} label={embed ? '嵌入模型' : '精排模型'}
      rules={disabled ? [] : [{ required: true, whitespace: true, message: '请填写模型名称' }]}>
      <Input disabled={disabled || undefined} />
    </Form.Item>
    {embed && <Form.Item name="embedDim" label="索引向量维度" extra="由现有索引固定">
      <InputNumber disabled style={{ width: '100%' }} />
    </Form.Item>}
  </div>
}

function AdvancedFields({ cfg }: { cfg: Config }) {
  const form = Form.useFormInstance()
  const useChat = Form.useWatch('vlmUseChat', form) ?? cfg.vlmUseChat
  return <>
    <details>
      <summary>独立知识库图片和扫描件</summary>
      <p className="echo-help">这些服务只用于独立知识库。项目文件、项目群和 Echo 附件不会发送到这些接口。</p>
      <h3>图片理解 <Tag>{cfg.runtime?.vlm ? cfg.vlmUseChat || !cfg.vlmUrl ? '复用主模型' : '独立接口' : '未配置'}</Tag></h3>
      <Form.Item name="vlmUseChat" valuePropName="checked"
        extra="仅用于知识库图片和视频画面。主模型须支持图文对话。未指定独立接口时，MiniMax-M3 会自动复用。">
        <Checkbox>使用主模型理解图片</Checkbox>
      </Form.Item>
      <div className="model-fields">
        <Form.Item name="vlmUrl" label="图片理解接口地址" extra="独立服务使用 multipart 上传图片，返回 caption 或 text。">
          <Input disabled={useChat || undefined} placeholder="https://example.com/caption" />
        </Form.Item>
        <KeyField name="vlmKey" label="图片理解 API Key" saved={cfg.hasVlmKey} clearName="clearVlmKey" disabled={useChat || undefined} />
        <Form.Item name="vlmModel" label="图片理解模型"><Input disabled={useChat || undefined} placeholder="独立服务可选" /></Form.Item>
      </div>
      <h3>文字识别（OCR） <Tag>{cfg.runtime?.ocr ? cfg.ocrUrl ? '独立接口' : '复用图片理解' : '未配置'}</Tag></h3>
      <div className="model-fields">
        <Form.Item name="ocrUrl" label="文字识别接口地址" extra="用于扫描 PDF。留空时复用图片理解服务。">
          <Input placeholder="https://example.com/extract" />
        </Form.Item>
        <KeyField name="ocrKey" label="文字识别 API Key" saved={cfg.hasOcrKey} clearName="clearOcrKey" />
      </div>
    </details>
    <h3>知识库音视频转写 <Tag>{cfg.runtime?.transcription ? cfg.transcribeUrl ? '独立接口' : '复用主模型网关' : '未配置'}</Tag></h3>
    <div className="model-fields">
      <Form.Item name="transcribeUrl" label="转写接口地址" extra="留空时可自动复用 MiniMax-M3 网关的 speech_to_text 服务。">
        <Input placeholder="https://example.com/v1/audio/transcriptions" />
      </Form.Item>
      <KeyField name="transcribeKey" label="转写 API Key" saved={cfg.hasTranscribeKey} clearName="clearTranscribeKey" />
      <Form.Item name="transcribeModel" label="转写模型" rules={[{ required: true, message: '请填写转写模型' }]}
        extra="MiniMax 转写接口会将默认 whisper-1 映射为 asr-1.0。"><Input /></Form.Item>
      <Form.Item name="transcribeTimeoutMs" label="转写超时（毫秒）" rules={[{ required: true, message: '请填写超时时间' }]}>
        <InputNumber min={5000} max={1800000} precision={0} style={{ width: '100%' }} />
      </Form.Item>
    </div>
    <Form.Item name="requiredCapabilities" label="生产就绪检查" extra="勾选的能力缺失时，健康检查会报告未就绪。">
      <Checkbox.Group options={[
        { label: '主模型', value: 'chat' }, { label: '独立知识库图片理解', value: 'kb_vlm' },
        { label: '独立知识库文字识别', value: 'kb_ocr' }, { label: '音视频转写', value: 'transcription' }
      ]} />
    </Form.Item>
  </>
}

function SectionForm({ cfg, reload, section }: SectionProps & { section: Section }) {
  const [form] = Form.useForm()
  const [busy, setBusy] = useState<'test' | 'save' | null>(null)
  const [dirty, setDirty] = useState(false)
  const [test, setTest] = useState<ConnectionCheck | null>(null)
  const enabled = Form.useWatch('rerankEnabled', form)
  const disabled = section === 'rerank' && (enabled ?? cfg.rerankEnabled) === false
  const model = Form.useWatch('embedModel', form)
  const url = Form.useWatch('embedUrl', form)
  const changed = section === 'embed' && dirty && (model !== cfg.embedModel || url !== (cfg.embedUrl ?? ''))
  const configured = section === 'chat' ? cfg.configured : section === 'embed' ? cfg.runtime?.semantic : cfg.runtime?.crossEncoder
  const check = dirty ? test : section === 'advanced' ? null : cfg.checks?.[section]
  const label = titles[section]
  const displayed = useRef(cfg)
  useEffect(() => {
    if (dirty || displayed.current === cfg) return
    displayed.current = cfg
    form.setFieldsValue(initialValues(cfg, section))
  }, [cfg, section, form, dirty])

  const save = async (values: Record<string, unknown>) => {
    setBusy('save')
    try {
      await api.putModelConfig({ section, ...values })
      for (const name of Object.keys(values)) {
        if (name.endsWith('Key') || name.startsWith('clear')) form.setFieldValue(name, undefined)
      }
      message.success(label + '已保存')
      await reload()
      setDirty(false)
      setTest(null)
    } catch { /* The API client displays the error. Keep all unsaved fields. */ }
    finally { setBusy(null) }
  }
  const verify = async () => {
    if (section === 'advanced') return
    setBusy('test')
    try {
      const values = await form.validateFields()
      const result = await ops.testModel(section, dirty ? values : undefined)
      if (result.stale) {
        message.warning('测试期间配置已变化，请刷新后重新测试')
        return
      }
      if (dirty) setTest(result)
      else await reload()
    } catch { /* Validation and API errors are displayed in place. */ }
    finally { setBusy(null) }
  }

  const verifyDocuments = async (model: string) => {
    if (dirty || !cfg.revision) return
    setBusy('test')
    try {
      await ops.testDocuments(model, cfg.revision)
      await reload()
    } catch { /* API errors are displayed in place. */ }
    finally { setBusy(null) }
  }

  const fields = <Form form={form} name={'model-' + section} layout="vertical" initialValues={initialValues(cfg, section)}
    disabled={!!busy} onValuesChange={() => { setDirty(true); setTest(null) }} onFinish={save}>
    {section === 'advanced' ? <AdvancedFields cfg={cfg} /> : <>
      <p className="echo-help">{help[section]}</p>
      {section === 'rerank' && <Form.Item name="rerankEnabled" valuePropName="checked" label="启用检索精排">
        <Switch aria-label="启用检索精排" />
      </Form.Item>}
      {section === 'chat' ? <MainFields cfg={cfg} /> : <SearchFields cfg={cfg} target={section} disabled={disabled} />}
      {section === 'embed' && (changed || cfg.runtime?.needsReindex) && <Alert type="warning" showIcon
        message={changed ? '更换嵌入模型后需要重建文档索引' : '部分文档仍使用旧模型的向量'}
        description="即使维度相同，不同模型的向量也不能混用。请在文档库批量重建索引。" />}
      {check && <Alert showIcon type={check.success ? 'success' : 'error'} message={check.message}
        description={`${check.draft ? '仅测试未保存的内容 · ' : ''}${fmtTime(check.checkedAt)} · ${check.latencyMs} ms${check.httpStatus ? ' · HTTP ' + check.httpStatus : ''}`} />}
    </>}
    <Space wrap>
      {section !== 'advanced' && <Button aria-label={'测试' + label + '连接'} loading={busy === 'test'} disabled={disabled || !!busy} onClick={verify}>测试连接</Button>}
      <Button type="primary" htmlType="submit" loading={busy === 'save'}>保存{label}</Button>
      {section !== 'advanced' && <span className="echo-help">测试会实际调用模型，不会保存修改。</span>}
    </Space>
  </Form>

  if (section === 'advanced') return fields
  const status = dirty ? '有未保存的修改' : disabled ? '已关闭' : !configured ? '未配置'
    : check ? (check.success ? '验证成功' : '验证未通过') : '已配置，待验证'
  return <Card title={label} extra={<Tag color={dirty ? 'processing' : !check ? 'default' : check.success ? 'success' : 'error'}>{status}</Tag>}>
    {fields}
    {section === 'chat' && !!cfg.documentModels?.length && <>
      <h3>主模型图文验证</h3>
      <p className="echo-help">仅向已保存的接收服务发送合成样本，最多调用三次，可能产生费用。图文验证结果保留 24 小时。临时错误可在 1 分钟后复检，模型、接收端或凭据变化后需重新验证。</p>
      {cfg.documentModels.map(item => <div key={item.model}><Space wrap>
        <span>{item.model} · {item.host}</span>
        <Tag color={item.mainImages ? 'success' : 'default'}>{{
          unknown: '未验证', unsupported: '未通过图文验证', temporary: '暂不可用，稍后重试',
          verified: '已验证，每次最多 ' + item.mainImages + ' 张'
        }[item.status]}</Tag>
        {item.checkedAt && <span className="echo-help">{fmtTime(item.checkedAt)}</span>}
        <Button disabled={dirty || !!busy} onClick={() => verifyDocuments(item.model)}>验证 {item.model} 图文</Button>
      </Space></div>)}
    </>}
  </Card>
}

export default function ModelConfig() {
  const [cfg, setCfg] = useState<Config | null>(null)
  const [error, setError] = useState(false)
  const load = async () => {
    try { setCfg(await api.getModelConfig()); setError(false) }
    catch { setError(true) }
  }
  useEffect(() => { void load() }, [])
  const retry = <Alert type="error" message="模型配置刷新失败" action={<Button onClick={load}>重试</Button>} />
  if (!cfg) return error ? retry : <LoadingState label="正在加载模型配置…" />
  return <div className="model-settings">
    {error && retry}
    {(['chat', 'embed', 'rerank'] as const).map(section =>
      <SectionForm key={section} section={section} cfg={cfg} reload={load} />)}
    <Collapse className="model-advanced" items={[{
      key: 'advanced', label: '高级设置', children: <SectionForm section="advanced" cfg={cfg} reload={load} />,
      extra: <span className="echo-help">独立知识库图片和扫描件、音视频转写与就绪检查</span>
    }]} />
    <GatewaySettings onSaved={load} />
  </div>
}
