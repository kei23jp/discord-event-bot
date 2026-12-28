import {check} from './api.mjs'

// Validate new input only. Old Discord cards must still be readable and removable.
const base=/[\p{L}\p{N}\p{P}\p{S}]/u
const hidden=/[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u2800]/u
const pictograph=/\p{Extended_Pictographic}/u
export function checkText(value,label,{multiline=false}={}) {
  check(typeof value==='string' && base.test(value),label+'には表示できる文字を入力してください。')
  // Preserve Japanese variation sequences and joined emoji (including skin tones).
  const chars=Array.from(value)
  for(const [i,c] of chars.entries()) {
    if(!hidden.test(c) || (multiline && c==='\n')) continue
    if(/\p{Variation_Selector}/u.test(c) && base.test(chars[i-1]||'')) continue
    if(c==='\u200d' && pictograph.test(chars[i+1]||'')) {
      let left=i-1
      while(left>=0 && /[\p{Variation_Selector}\p{Emoji_Modifier}]/u.test(chars[left])) left--
      if(pictograph.test(chars[left]||'')) continue
    }
    check(false,label+'に使えない不可視文字・制御文字'+(multiline?'':'・改行')+'が含まれています。入力し直してください。')
  }
}

// Escape Discord formatting without changing the stored identity or card metadata.
export const plain=s=>s.replace(/([\\*_[\]~|<>#$@`])/g,'\\$1')
