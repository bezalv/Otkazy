const normalize = value => String(value || '').toLocaleLowerCase('ru').replace(/ё/g,'е').replace(/\s+/gu,' ').trim();

/** Роль модели требует цитируемого основания в том же изображении.
 * Это вывод по содержанию, не подтверждённый идентификатор пользователя Б24.
 * Неуверенность сохраняется в фактах, а не блокирует всю переписку.
 */
export function annotateScreenshotRoles(parsed) {
  const shots = new Map(parsed.screenshots.map(shot => [Number(shot.file_id),shot]));
  const turns = parsed.turns.map(turn => {
    const shot = shots.get(Number(turn.file_id));
    const text = parsed.turns.filter(t => Number(t.file_id) === Number(turn.file_id)).map(t => t.text || '').join('\n');
    const quoted = evidence => typeof evidence === 'string' && normalize(evidence).length >= 6
      && normalize(text).includes(normalize(evidence));
    const type = ['customer','internal'].includes(shot?.dialogue_type) && quoted(shot.role_evidence)
      ? shot.dialogue_type : 'unknown';
    let speaker = 'unknown';
    // Внутренний разговор не становится клиентским даже при ошибочном speaker
    // модели. Без отдельного подтверждения сотрудника оставляем unknown.
    if (quoted(turn.role_evidence) && (turn.speaker === 'manager'
        || (turn.speaker === 'client' && type === 'customer'))) speaker = turn.speaker;
    return {...turn, speaker, dialogue_type:type,
      interlocutor_name:typeof shot?.interlocutor_name === 'string' ? shot.interlocutor_name.slice(0,200) : '',
      role_evidence:speaker === 'unknown' ? '' : turn.role_evidence.slice(0,1000),
      role_method:speaker === 'unknown' ? 'unresolved' : 'screenshot_content_inference_v1'};
  });
  return {...parsed,turns};
}
