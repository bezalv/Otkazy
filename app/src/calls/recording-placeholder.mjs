// MANGO публикует временный MP3 с таким именем до появления разговора.
// В наблюдавшемся файле звучит «Пожалуйста, подождите завершения обработки».
// Имя определяет только необходимость дождаться записи, не содержание звонка.
export function isRecordingPlaceholder(file) {
  const name = file?.name ?? file?.NAME;
  if (typeof name !== 'string') return false;
  const match = /^([A-Za-z0-9+_=-]+)_dummy\.mp3$/i.exec(name);
  if (!match) return false;
  return /^\d+:\d+:\d+:\d+$/.test(Buffer.from(match[1], 'base64').toString('utf8'));
}
