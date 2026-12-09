import { CLOSURE_POLICY_VERSION, factoryReason } from './closure-policy.mjs';
import { buildFinalOutput } from '../agents/final-output.mjs';

export function factoryResult(collection) {
  const deal=collection.deal_data,reason=factoryReason(deal);
  if(!reason)throw Error('Не подтверждена причина отказа нашей компании');
  const exact=`В карточке выбрана причина «${reason}». По согласованному правилу этого достаточно для правомерного закрытия.`;
  const judge={verdict:'правомерен',verdict_reason_short:'отказ нашей компании',exact_reason:exact,
    recoverable_level:null,closure_reason_class:'other',misplaced:false,correct_stage:null,
    manager_mistakes:[],questions_for_manager:[],key_signals:[],technical_case:false,
    risk_factors:[{factor:exact,proof_fact_ids:['metric:policy_factory_refusal'],proof_type:'metric'}]};
  const packet={policy_version:CLOSURE_POLICY_VERSION,deal_card:{...deal,communications:undefined},
    facts:[],metrics:{cutoff_at:deal.lose_date,policy_factory_refusal:reason}};
  const analysis=buildFinalOutput({judge,judge_model:'none (factory reason rule)',judge_usage:{},
    writer_model:null,writer_usage:null,facts_packet:packet,deal_card:packet.deal_card,
    final_comment:exact,proof_warnings:[],proof_errors_count:0},{});
  analysis.multi_agent_analysis.data_scope='not_collected';
  analysis.multi_agent_analysis.data_scope_reason='factory_reason_sufficient';
  return {status:'processed',collection,dealData:deal,analysis};
}
