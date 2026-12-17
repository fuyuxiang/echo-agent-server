import { useState } from 'react'
import { Alert, Button, Modal, Space, Upload, type UploadFile } from 'antd'
import { UploadOutlined } from '@ant-design/icons'
import { isAxiosError } from 'axios'
import { importMembers, type MemberImportResult } from '../api'
import type { Envelope } from '../types'

export default function MemberImportModal({ onClose, onImported }: { onClose: () => void; onImported: () => void }) {
  const [file, setFile] = useState<(File & Pick<UploadFile, 'uid'>) | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<MemberImportResult>()

  const submit = async () => {
    if (!file || busy) return
    setBusy(true)
    setError('')
    try {
      setResult(await importMembers(file))
      onImported()
    } catch (err) {
      setError((isAxiosError<Envelope<null>>(err) && err.response?.data?.msg) || '未收到导入结果，可以重新导入同一文件。')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open title="导入成员" okText="开始导入" cancelText="取消"
      confirmLoading={busy} okButtonProps={{ disabled: !file }} cancelButtonProps={{ disabled: busy }}
      maskClosable={false} closable={!busy} keyboard={!busy} onOk={submit} onCancel={onClose}
      footer={result ? <Button type="primary" onClick={onClose}>完成</Button> : undefined}
    >
      {result ? (
        <Alert type="success" showIcon message="导入完成" description={
          `已处理 ${result.rows} 行，新建 ${result.createdMembers} 位成员，更新 ${result.updatedMembers} 位，`
          + `${result.unchangedMembers} 位已有相同配置，新建 ${result.createdGroups} 个分组。`
        } />
      ) : (
        <Space direction="vertical" style={{ width: '100%' }}>
          <div>上传 .xlsx 文件，前三列依次填写「部门」「姓名」「姓名全拼」。每张可见工作表可以带一行表头。</div>
          <div className="echo-help">按工作表和行顺序导入，首个部门用于填写空白的主归属部门。同一成员的各个部门都会加入知识访问分组。</div>
          <div className="echo-help">新成员的初始密码为用户名加 @Bonc。</div>
          <Upload
            accept=".xlsx" maxCount={1} fileList={file ? [file] : []} disabled={busy}
            beforeUpload={selected => {
              if (!/\.xlsx$/i.test(selected.name)) {
                setError('请选择 .xlsx 格式的 Excel 文件')
                return Upload.LIST_IGNORE
              }
              setFile(selected)
              setError('')
              return false
            }}
            onRemove={() => { setFile(null); setError('') }}
          >
            <Button icon={<UploadOutlined />} disabled={busy}>选择 Excel 文件</Button>
          </Upload>
          {busy && <div role="status">正在导入成员…</div>}
          {error && <Alert type="error" showIcon message={error} />}
        </Space>
      )}
    </Modal>
  )
}
