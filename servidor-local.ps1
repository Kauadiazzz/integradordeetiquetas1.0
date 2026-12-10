# Servidor local do Integrador de Etiquetas - somente para este computador.
# Abre o app em http://localhost:<porta>/ no navegador padrao. Feche a janela para encerrar.
# Nao precisa de Node.js nem de npm: usa apenas o PowerShell que ja vem no Windows.
param([switch]$SemNavegador)

$raiz = Split-Path -Parent $MyInvocation.MyCommand.Path
$tipos = @{
  '.html' = 'text/html; charset=utf-8'
  '.css'  = 'text/css; charset=utf-8'
  '.js'   = 'application/javascript; charset=utf-8'
}

# Escuta apenas no proprio computador (127.0.0.1), na primeira porta livre entre 8080 e 8099.
$servidor = $null
foreach ($p in 8080..8099) {
  try {
    $l = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $p)
    $l.Start()
    $servidor = $l
    $porta = $p
    break
  } catch { }
}
if (-not $servidor) {
  Write-Host 'Nenhuma porta livre entre 8080 e 8099. Feche outros programas e tente de novo.'
  exit 1
}

$url = "http://localhost:$porta/"
Write-Host ''
Write-Host "  Integrador de Etiquetas aberto em $url"
Write-Host '  Os PDFs sao processados no navegador; nada sai deste computador.'
Write-Host '  Para encerrar, feche esta janela.'
Write-Host ''
if (-not $SemNavegador) { Start-Process $url }

while ($true) {
  $cliente = $servidor.AcceptTcpClient()
  try {
    $fluxo = $cliente.GetStream()
    $leitor = New-Object System.IO.StreamReader($fluxo, [System.Text.Encoding]::ASCII, $false, 8192, $true)
    $linha = $leitor.ReadLine()
    while ($true) { $h = $leitor.ReadLine(); if ($null -eq $h -or $h -eq '') { break } }
    $metodo = ''
    $caminho = ''
    if ($linha -match '^(GET|HEAD) (\S+)') { $metodo = $Matches[1]; $caminho = $Matches[2] }
    $caminho = [System.Uri]::UnescapeDataString(($caminho -split '\?')[0]).TrimStart('/')
    if ($caminho -eq '') { $caminho = 'index.html' }
    $ext = [System.IO.Path]::GetExtension($caminho).ToLower()
    # Entrega so os arquivos do app que ficam nesta pasta (index.html, estilos.css, app.js);
    # nunca subpastas, como a de PDFs de referencia.
    $arquivo = $null
    if ($metodo -and $caminho -notmatch '[\\/:]' -and $tipos.ContainsKey($ext)) {
      $candidato = Join-Path $raiz $caminho
      if (Test-Path -LiteralPath $candidato -PathType Leaf) { $arquivo = $candidato }
    }
    if ($arquivo) {
      $corpo = [System.IO.File]::ReadAllBytes($arquivo)
      $cab = "HTTP/1.1 200 OK`r`nContent-Type: $($tipos[$ext])`r`nContent-Length: $($corpo.Length)`r`nCache-Control: no-store`r`nConnection: close`r`n`r`n"
    } else {
      $corpo = [System.Text.Encoding]::ASCII.GetBytes('Nao encontrado')
      $cab = "HTTP/1.1 404 Not Found`r`nContent-Type: text/plain; charset=utf-8`r`nContent-Length: $($corpo.Length)`r`nConnection: close`r`n`r`n"
    }
    $b = [System.Text.Encoding]::ASCII.GetBytes($cab)
    $fluxo.Write($b, 0, $b.Length)
    if ($metodo -ne 'HEAD') { $fluxo.Write($corpo, 0, $corpo.Length) }
    $fluxo.Flush()
  } catch {
  } finally {
    $cliente.Close()
  }
}
