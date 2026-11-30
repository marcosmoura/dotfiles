local filetypes = {
  "css",
  "graphql",
  "html",
  "less",
  "markdown",
  "markdown.mdx",
  "scss",
  "toml",
  "yaml",
}

return {
  {
    "stevearc/conform.nvim",
    optional = true,
    opts = function(_, opts)
      opts.formatters_by_ft = opts.formatters_by_ft or {}
      for _, filetype in ipairs(filetypes) do
        if filetype == "markdown" or filetype == "markdown.mdx" then
          opts.formatters_by_ft[filetype] = { "oxfmt", "markdownlint-cli2", "markdown-toc" }
        else
          opts.formatters_by_ft[filetype] = { "oxfmt" }
        end
      end
    end,
  },
}
