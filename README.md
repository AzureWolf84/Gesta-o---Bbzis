# GestaçãoCare — Monitoramento Pré-Natal (PWA)

Aplicativo Web Progressivo (**PWA**) *offline-first* desenvolvido com arquitetura plana (zero subpastas) para acompanhamento diário da gestação: **pressão arterial**, **perfil glicêmico capilar** (jejum, 1h pós-café, 1h pós-almoço e 1h pós-janta), **peso corporal** e **data**.

## Funcionalidades Principais

- **Registro Diário Consolidado:** Preenchimento livre e progressivo ao longo do dia por data (`YYYY-MM-DD`), com validação fisiológica contra erros de digitação.
- **Classificação Clínica Automática (SBD / FEBRASGO):**
  - Glicemia em Jejum: meta `65 a 94 mg/dL` (alerta `≥ 95 mg/dL` ou hipoglicemia `< 65 mg/dL`).
  - Glicemia 1h Pós-Refeição: meta `65 a 139 mg/dL` (alerta `≥ 140 mg/dL`).
  - Pressão Arterial: Normal `< 120/80 mmHg`, Atenção `120–139 / 80–89 mmHg`, Alerta `≥ 140/90 mmHg` e Alerta Crítico obstétrico `≥ 160/110 mmHg`.
  - Todos os limiares podem ser personalizados na aba **Backup & Metas**.
- **Dashboard Analítico Nativo:** Indicadores estatísticos (KPIs) e 3 gráficos vetoriais renderizados localmente via HTML5 `<canvas>` (Curva Glicêmica, Pressão Arterial e Peso).
- **Histórico & Relatório Médico PDF (A4):** Tabela cronológica filtrável e layout vetorial de impressão (`@media print`) pronto para salvar como PDF e enviar ao obstetra.
- **100% Offline & Portável:** Persistência local em **IndexedDB** (com fallback automático para `localStorage`) e exportação/importação de backup `.json` (mesclagem inteligente ou substituição) para sincronizar dados entre aparelhos.

## Estrutura do Repositório (Sem Pastas)

```text
/
├── index.html      # Estrutura SPA, formulários, dashboard, histórico e folha A4
├── styles.css      # Estilos responsivos mobile-first e regras de impressão PDF
├── app.js          # IndexedDB, motor clínico SBD/FEBRASGO, gráficos Canvas e backup JSON
├── manifest.json   # Configuração PWA com ícones SVG embutidos
├── sw.js           # Service Worker offline-first
└── README.md       # Documentação do projeto
```

## Como Publicar no GitHub Pages

1. Crie um repositório no GitHub (público ou privado, conforme seu plano) e envie os 6 arquivos diretamente na **raiz** (`/`), sem criar pastas.
2. Acesse **Settings** $ightarrow$ **Pages** no repositório.
3. Em **Build and deployment** $ightarrow$ **Source**, selecione **Deploy from a branch**.
4. Escolha a branch `main` (ou `master`) e a pasta `/ (root)`, depois clique em **Save**.
5. Aguarde cerca de 1 minuto e abra a URL gerada (`https://seu-usuario.github.io/nome-do-repositorio/`).

## Como Instalar no Celular (PWA)

- **Android (Chrome / Edge):** Abra o link do GitHub Pages, toque no menu (`⋮`) e selecione **Adicionar à tela inicial** ou **Instalar aplicativo**.
- **iPhone / iPad (Safari):** Abra o link no Safari, toque no ícone **Compartilhar** (quadrado com seta para cima) e selecione **Adicionar à Tela de Início**.
