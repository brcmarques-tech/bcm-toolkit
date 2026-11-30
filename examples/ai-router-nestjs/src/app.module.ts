import { Body, Controller, Headers, Module, Post } from '@nestjs/common'

import { AiModule } from './ai.module.js'
import { CategorizeService } from './categorize.service.js'

@Controller('expenses')
class ExpensesController {
  constructor(private readonly service: CategorizeService) {}

  @Post('categorize')
  categorize(@Body() body: { lines: string[]; categories: string[] }, @Headers('x-tenant-id') tenantId?: string) {
    return this.service.categorize(body.lines, body.categories, tenantId ?? 'demo')
  }
}

@Module({
  imports: [AiModule],
  controllers: [ExpensesController],
  providers: [CategorizeService]
})
export class AppModule {}
