import type { Deps } from '../../types.js'
import { DIRECT_TRANSCRIPTION_MAX_BYTES, ffmpegAvailable } from '../parsers/media.js'

/** Reject media types before persisting a job that cannot possibly complete. */
export async function sourceCapabilityError(
  sourceType: string,
  deps: Pick<Deps, 'vlmClient' | 'transcriptionClient'>,
  byteSize?: number,
  project = false
): Promise<string | null> {
  if (project && sourceType === 'image') return null
  if (project && sourceType === 'video') return '项目文档不使用独立视频画面识别，请提交文字材料'
  if ((sourceType === 'image' || sourceType === 'video') && !deps.vlmClient.configured) {
    return sourceType === 'video'
      ? '图片理解服务未配置，暂不能解析视频画面'
      : '图片理解服务未配置，暂不能上传图片'
  }
  if ((sourceType === 'audio' || sourceType === 'video') && !deps.transcriptionClient.configured) {
    return '音视频转写服务未配置，暂不能上传音频或视频'
  }
  const needsFfmpeg = sourceType === 'video'
    || (sourceType === 'audio' && byteSize != null && byteSize > DIRECT_TRANSCRIPTION_MAX_BYTES)
  if (needsFfmpeg && !(await ffmpegAvailable())) {
    return '服务器未安装 ffmpeg，暂不能处理视频或大音频'
  }
  return null
}
