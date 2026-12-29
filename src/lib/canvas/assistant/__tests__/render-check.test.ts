import { checkCanvasEdit } from '../render-check';

const existing='<style>.label{font:80px Arial}</style><div>Message</div>';
it.each(['<style>/* comment */.a{color:white}</style>','<div style="FONT:60px Arial"></div>',
  '<style>.x{animation-name:appear}</style>','<style>@media screen{}</style>'])('guards newly authored CSS: %s',html=>{
  expect(()=>checkCanvasEdit({action:'create',html})).toThrow(/Canvas drops/);
});
it('checks final patch context, not individual fragments or literal text',()=>{
  const original='<style>.a{color:white}</style><div>font:Arial @keyframes</div>';
  expect(()=>checkCanvasEdit({action:'patch',changes:[{old_text:'white',new_text:'white;font:20px Arial'}]},original)).toThrow(/Canvas drops/);
  checkCanvasEdit({action:'create',html:original});
  checkCanvasEdit({action:'patch',changes:[{old_text:'Message',new_text:'Updated'}]},existing);
  checkCanvasEdit({action:'replace',html:'<div data-enter="slide-up" data-enter-ms="500" style="font-size:80px;color:white">Hello</div>'},existing);
});