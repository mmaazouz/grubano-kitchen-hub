import React from 'react'
import {createRoot} from 'react-dom/client'
import {useCheckoutConfirmation} from '../../lib/use-checkout-confirmation'
const w=window as any
w.calls=[]; w.queue=[]; w.hold=false; w.pending=[]
function Probe(p:{stage:string,checkoutStamp:string|null,orderId:string}){
 useCheckoutConfirmation({...p,post:async id=>{
   w.calls.push({id,stamp:p.checkoutStamp})
   if(w.hold) return new Promise(resolve=>w.pending.push(resolve))
   return w.queue.shift()??{ok:true,status:200,paymentStatus:'paid'}
 },sleep:async()=>{}})
 return React.createElement('span',null,p.checkoutStamp)
}
const root=createRoot(document.getElementById('root')!)
w.render=(stage:string,stamp:string|null,id:string)=>root.render(
 React.createElement(React.StrictMode,null,React.createElement(Probe,{stage,checkoutStamp:stamp,orderId:id})))
w.render('loading',null,'x')
