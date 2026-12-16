import type { RulePack } from '@fortis/shared';

import { AUTH_RULES } from './auth';
import { OTHER_AUTH_RULES } from './auth-languages';
import { FINTECH_RULES } from './fintech';
import { CSHARP_FINTECH_RULES } from './fintech-csharp';
import { GO_FINTECH_RULES } from './fintech-go';
import { JVM_FINTECH_RULES } from './fintech-jvm';
import { MONEY_RULES } from './fintech-money';
import { MONEY_LANGUAGE_RULES } from './fintech-money-languages';
import { PHP_FINTECH_RULES } from './fintech-php';
import { HIDDEN_CODE_RULES } from './hidden-code';
import { INFRASTRUCTURE_RULES } from './infrastructure';
import { FORMAT_RULES } from './infrastructure-formats';
import { MOBILE_RULES } from './mobile';
import { genericSecretRule, paymentKeyRule } from './secrets';
import { SUPPLY_CHAIN_RULES } from './supply-chain';
import type { FileRule } from './types';

export const FILE_RULES: FileRule[] = [paymentKeyRule, genericSecretRule, ...FINTECH_RULES, ...GO_FINTECH_RULES, ...CSHARP_FINTECH_RULES, ...PHP_FINTECH_RULES, ...JVM_FINTECH_RULES, ...MONEY_RULES, ...MONEY_LANGUAGE_RULES, ...AUTH_RULES, ...OTHER_AUTH_RULES, ...SUPPLY_CHAIN_RULES, ...HIDDEN_CODE_RULES, ...INFRASTRUCTURE_RULES, ...FORMAT_RULES, ...MOBILE_RULES];

export const rulesFor = (packs: readonly RulePack[]) => FILE_RULES.filter((r) => packs.includes(r.pack));
